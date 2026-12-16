import numpy as np
import time
import json
import cv2
from urllib.parse import urlparse
from websockets.exceptions import ConnectionClosedOK, ConnectionClosedError
from fastapi import APIRouter, Depends, Query, WebSocket, File, UploadFile, HTTPException
from supabase import AsyncClient
from dependencies import get_current_user, get_supabase, verify_token, get_face_app, get_embedding_store
from utils.cache import EmbeddingStore

router = APIRouter()

def normalize(vec: np.ndarray) -> np.ndarray:
    norm = np.linalg.norm(vec)
    if norm == 0:
        return vec
    return vec / norm

@router.post("/setup-profile")
async def setup_profile(
    file: UploadFile  = File(...),
    db: AsyncClient   = Depends(get_supabase),
    user              = Depends(get_current_user),
    face_app          = Depends(get_face_app),
):

    contents = await file.read()
    if not contents:
        raise HTTPException(status_code=400, detail="Uploaded file is empty")

    np_img = np.frombuffer(contents, np.uint8)
    img_bgr = cv2.imdecode(np_img, cv2.IMREAD_COLOR)
    if img_bgr is None:
        raise HTTPException(status_code=422, detail="Could not read image file")

    faces = face_app.get(img_bgr)

    if not faces:
        raise HTTPException(
            status_code=422,
            detail="Aucun visage détecté — veuillez utiliser une photo avec un seul visage",
        )
    if len(faces) > 1:
        raise HTTPException(
            status_code=422,
            detail="Beaucoup de visages détectés — veuillez utiliser une photo avec un seul visage",
        )

    existing = await db.table("student").select("profile").eq("id", user.userid).execute()

    if existing.data and existing.data[0].get("profile"):
        old_url = existing.data[0]["profile"]
        parsed  = urlparse(old_url)
        bucket_prefix = "/storage/v1/object/public/student-assets/"
        if bucket_prefix in parsed.path:
            old_path = parsed.path.split(bucket_prefix, 1)[1]
            try:
                await db.storage.from_("student-assets").remove([old_path])
            except Exception:
                pass

    ext  = (file.filename or "photo.jpg").rsplit(".", 1)[-1].lower()
    ext  = ext if ext in {"jpg", "jpeg", "png", "webp"} else "jpg"
    path = f"profiles/{user.userid}_{int(time.time())}.{ext}"

    try:
        await db.storage.from_("student-assets").upload(
            path,
            contents,
            file_options={
                "content-type": file.content_type or f"image/{ext}",
                "upsert": "false",
            },
        )
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Storage upload failed: {str(e)}")

    profile_url = await db.storage.from_("student-assets").get_public_url(path)

    result = await (
        db.table("student")
        .update({"profile": profile_url, "embedding": normalize(faces[0].embedding).tolist()})
        .eq("id", user.userid)
        .execute()
    )

    if not result.data:
        raise HTTPException(status_code=404, detail="Student not found")

    return {"message": "Profile set up successfully", "profile_url": profile_url}

@router.post("/embeddings")
async def get_embeddings(
    data: dict,
    embedding_store: EmbeddingStore = Depends(get_embedding_store),
):
    class_id = data.get("class_id")
    if not class_id:
        raise HTTPException(status_code=422, detail="class_id is required")

    await embedding_store.ensure_loaded(class_id, force=True)

    loaded = len(embedding_store._cache.get(class_id, {}))
    if not loaded:
        return {"status": "error", "message": "Aucun étudiant trouvé pour cette salle"}

    return {
        "status": "success",
        "message": "Prêt pour reconnaissance",
        "loaded": loaded,
        "excluded_penalized": embedding_store.blocked_now(class_id),
    }

@router.websocket("/recognize")
async def ws_recognize(ws: WebSocket, token: str = Query(...)):
    user = await verify_token(token)
    if not user:
        await ws.close(code=403)
        return

    await ws.accept()

    face_app        = ws.app.state.face_app
    spoof_detector  = ws.app.state.antispoof_detector
    db: AsyncClient = ws.app.state.supabase
    cooldown        = ws.app.state.cooldown_store
    embedding_store = ws.app.state.embedding_store 

    try:
        while True:
            try:
                message = await ws.receive_text()
            except (ConnectionClosedOK, ConnectionClosedError) as e:
                print(f"[WS] Client disconnected during receive_text: {e}")
                break

            try:
                data         = json.loads(message)
                classroom_id = data.get("classroom_id")
            except Exception as e:
                print(f"[WS] Bad metadata: {e}")
                try:
                    await ws.receive_bytes()
                except Exception:
                    break
                continue

            if not classroom_id:
                await ws.send_json({"status": "error", "message": "classroom_id is required"})
                try:
                    await ws.receive_bytes()
                except Exception:
                    break
                continue

            try:
                img_data = await ws.receive_bytes()
            except (ConnectionClosedOK, ConnectionClosedError) as e:
                print(f"[WS] Client disconnected during receive_bytes: {e}")
                break

            if not img_data:
                await ws.send_json({"status": "error", "message": "Image non défini!"})
                continue

            try:
                np_img = np.frombuffer(img_data, np.uint8)
                img    = cv2.imdecode(np_img, cv2.IMREAD_COLOR)

                if img is None:
                    await ws.send_json({"status": "error", "message": "Image invalide"})
                    continue

                faces           = face_app.get(img)
                matches         = set()
                spoof_detected  = False
                distance_status = None   # too_close | too_far | off_center
                await embedding_store.ensure_loaded(classroom_id)

                for face in faces:
                    # 1. Passive Anti-Spoof Gate on each detected face
                    result = spoof_detector.predict(img, face.bbox)
                    print(
                        f"[WS] antispoof status={result.status} score={result.score:.3f} "
                        f"p2.7={result.p_2_7:.3f} p4.0={result.p_4_0:.3f} "
                        f"face_ratio={result.face_ratio:.3f} ctx={result.context_2_7:.2f}"
                    )

                    # Framing problem: not a spoof verdict, just ask the user to adjust
                    if result.status in ("too_close", "too_far", "off_center"):
                        if distance_status != "too_close":
                            distance_status = result.status
                        continue

                    if not result.is_real:
                        spoof_detected = True
                        continue

                    # 2. Match embedding only for verified real faces
                    match_result = embedding_store.match(classroom_id, face.embedding.flatten())
                    if not match_result:
                        continue
                    student_id, name = match_result
                    matches.add(name)

                    if cooldown.is_on_cooldown(classroom_id, student_id):
                        print("on cooldown")
                        continue

                    insert_response = await (
                        db.table("attendance")
                        .insert({
                            "student_id":   student_id,
                            "classroom_id": classroom_id,
                        })
                        .execute()
                    )

                    checked_val = insert_response.data[0]["checked"] if insert_response.data else None
                    cooldown.mark_locally(classroom_id, student_id, checked_val)
                    print(f"[WS] Attendance marked: {name}")

                # Alert the React Native app if a spoof was blocked and no real match succeeded.
                if spoof_detected and not matches:
                    await ws.send_json({
                        "status": "spoof_detected",
                        "users":  [],
                    })
                elif distance_status and not matches:
                    await ws.send_json({
                        "status": distance_status,
                        "users":  [],
                    })
                else:
                    await ws.send_json({
                        "status": "success",
                        "users":  list(matches),
                    })

            except (ConnectionClosedOK, ConnectionClosedError) as e:
                print(f"[WS] Client disconnected during processing: {e}")
                break

            except Exception as e:
                print(f"[Error] Processing frame: {e}")
                try:
                    await ws.send_json({"status": "error", "message": str(e)})
                except Exception:
                    break

    except Exception as e:
        print(f"[WS] Outer error: {e}")

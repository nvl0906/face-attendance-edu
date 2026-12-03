import os
from contextlib import asynccontextmanager
from fastapi import FastAPI, Request, status
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import ORJSONResponse
from fastapi.responses import JSONResponse
from fastapi.exceptions import RequestValidationError
from insightface.app import FaceAnalysis
from supabase import acreate_client
from  routers import faceRouter
from utils.cache import CooldownStore, EmbeddingStore
from utils.antispoof import AntiSpoofDetector
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent
ANTISPOOF_DIR = BASE_DIR / "models" / "antispoof"

@asynccontextmanager
async def lifespan(app: FastAPI):
    url = os.getenv("FAE_SUPABASE_URL")
    key = os.getenv("FAE_SUPABASE_KEY")
    
    # Only load detection + recognition — skip landmark, age/gender, gaze
    face_app = FaceAnalysis(
        name="buffalo_l",
        root="/app",
        allowed_modules=['detection', 'recognition'],
        providers=[
            (
                'CUDAExecutionProvider', {
                    'device_id':                0,
                    'arena_extend_strategy':    'kNextPowerOfTwo',
                    'gpu_mem_limit':            2 * 1024 * 1024 * 1024,  # 2GB cap
                    'cudnn_conv_algo_search':   'EXHAUSTIVE',  # finds fastest conv algo
                    'do_copy_in_default_stream': True,
                }
            ),
            'CPUExecutionProvider',  # fallback if CUDA op isn't supported
        ]
    )
    face_app.prepare(ctx_id=0, det_size=(320, 320))
    
    supabase_client = await acreate_client(url, key)
    
    app.state.supabase = supabase_client
    app.state.cooldown_store = CooldownStore(supabase_client, cooldown_minutes=1)
    app.state.embedding_store = EmbeddingStore(supabase_client)
    app.state.face_app = face_app
    app.state.antispoof_detector = AntiSpoofDetector(
        model_2_7_path=str(ANTISPOOF_DIR / "miniFASNet_V2_2_7.onnx"),
        model_4_0_path=str(ANTISPOOF_DIR / "miniFASNet_V2_4_0.onnx"),
    )
    
    await app.state.cooldown_store.start()
    await app.state.embedding_store.start()

    yield

    del app.state.face_app 
    await app.state.cooldown_store.stop()
    await app.state.embedding_store.stop()
    await app.state.supabase.postgrest.aclose()

app = FastAPI(default_response_class=ORJSONResponse, lifespan=lifespan)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["https://presensia.samtech.qzz.io"],
    allow_credentials=True,
    allow_methods=["GET", "POST", "PUT", "DELETE", "PATCH"],
    allow_headers=["*"],
    expose_headers=["*"],
)  

app.include_router(faceRouter.router)  
@app.get("/health")
async def health():
    return {
        "status": "ok",
        "model_loaded": getattr(app.state, "face_app", None) is not None,
    }
    
@app.exception_handler(RequestValidationError)
async def validation_exception_handler(request: Request, exc: RequestValidationError):
    first_error = exc.errors()[0]
    raw_msg = first_error["msg"]
    
    clean_msg = raw_msg.replace("Value error, ", "")
    return JSONResponse(
        status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
        content={"message": clean_msg, "field": first_error["loc"][-1]},
    )



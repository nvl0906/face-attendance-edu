import { useState, useRef, useEffect } from 'react';
import { View, Text, StyleSheet, TouchableOpacity } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { MaterialCommunityIcons } from '@expo/vector-icons';
import { useNavigation } from '@react-navigation/native';
import { useIsFocused } from '@react-navigation/core';
import Toast from 'react-native-toast-message';
import * as SecureStore from 'expo-secure-store';
import { useAudioPlayer, setAudioModeAsync } from 'expo-audio';
import useUserStore from '../stores/useUserStore';
import api from '../utils/api';
import { useCameraDevice, Camera, useFrameProcessor, useCameraPermission } from 'react-native-vision-camera';
import { useFaceDetector } from 'react-native-vision-camera-face-detector';
import { Worklets } from 'react-native-worklets-core';

/* ── audio assets ────────────────────────────────────────────────────────── */
// Make sure these files exist in your assets/sounds/ directory
const MERCI_SOUND = require('../assets/sounds/merci.mp3');
const ECHEC_SOUND = require('../assets/sounds/echec.mp3');

/* ── helpers ─────────────────────────────────────────────────────────────── */

const toMinutes = (timeStr) => {
  if (!timeStr) return 0;
  const [h, m] = timeStr.split(':').map(Number);
  return h * 60 + m;
};

const getCheckType = (classroom) => {
  const now  = new Date();
  const curr = now.getHours() * 60 + now.getMinutes();
  const GRACE = 1;
  const windows = [
    { type: 'morning_in',    pivot: toMinutes(classroom.start_morning)   },
    { type: 'morning_out',   pivot: toMinutes(classroom.end_morning)     },
    { type: 'afternoon_in',  pivot: toMinutes(classroom.start_afternoon) },
    { type: 'afternoon_out', pivot: toMinutes(classroom.end_afternoon)   },
  ];
  for (const { type, pivot } of windows) {
    if (curr >= pivot - GRACE && curr <= pivot + GRACE) return type;
  }
  let nearest = windows[0], minDist = Infinity;
  for (const w of windows) {
    const dist = Math.abs(curr - w.pivot);
    if (dist < minDist) { minDist = dist; nearest = w; }
  }
  return nearest.type;
};

const formatTime = (date) =>
  date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });

const formatDate = (date) =>
  date.toLocaleDateString('fr-FR', {
    weekday: 'long', day: '2-digit', month: 'long', year: 'numeric',
  });

const CHECK_TYPE_LABELS = {
  morning_in:    { label: 'Matin',      icon: 'weather-sunny',         color: 'green' },
  morning_out:   { label: 'Matin',      icon: 'weather-sunny-off',     color: 'red'   },
  afternoon_in:  { label: 'Après-midi', icon: 'weather-partly-cloudy', color: 'green' },
  afternoon_out: { label: 'Après-midi', icon: 'weather-night',         color: 'red'   },
};

const LIVENESS_UI = {
  prompt_liveness: {
    text: 'Clignez des yeux',
    icon: 'face-recognition',
    bg: 'rgba(15, 23, 42, 0.82)',
    border: '#38BDF8',
    color: '#F8FAFC',
  },
  verified: {
    text: 'Vérification en cours...',
    icon: 'check-circle-outline',
    bg: 'rgba(6, 78, 59, 0.88)',
    border: '#34D399',
    color: '#ECFDF5',
  },
  spoof: {
    text: 'Écran ou photo détecté',
    icon: 'alert-circle-outline',
    bg: 'rgba(127, 29, 29, 0.90)',
    border: '#F87171',
    color: '#FEF2F2',
  },
  too_close: {
    text: 'Éloignez-vous un peu',
    icon: 'arrow-collapse-all',
    bg: 'rgba(120, 53, 15, 0.90)',
    border: '#FBBF24',
    color: '#FFFBEB',
  },
  too_far: {
    text: 'Rapprochez-vous',
    icon: 'arrow-expand-all',
    bg: 'rgba(120, 53, 15, 0.90)',
    border: '#FBBF24',
    color: '#FFFBEB',
  },
  off_center: {
    text: 'Centrez votre visage dans l’ovale',
    icon: 'target',
    bg: 'rgba(120, 53, 15, 0.90)',
    border: '#FBBF24',
    color: '#FFFBEB',
  },
};

const DISTANCE_STATUSES = ['too_close', 'too_far', 'off_center'];

const LOOP_TICK_MS = 1000;

/* ── distance band (face size relative to the short side of the frame) ──────
   Server band is MIN 0.25 / MAX 0.60; keep this one stricter so honest users
   are guided before the server has to reject them.

   Why 0.30 – 0.42 (anti phone-replay tuning, estimates for a Redmi Note 9
   class phone, body ≈ 77 × 162 mm, showing a selfie-style video):
   - A real face in the oval at roughly 33–47 cm from the camera gives ≈ 0.30–0.42.
   - A face shown on a phone screen is only ~5 cm wide, so the phone has to be
     held very close to the lens to reach the same ratio. Once the ratio goes
     above ~0.42 the phone's top/bottom edges start to leave the frame, which
     hides the bezel from the server's screen/photo detector. Capping at 0.42
     keeps the phone border inside the picture in most cases.
   - Below 0.30 the face is too small for reliable recognition.

   These numbers depend on the front camera's field of view, so calibrate:
   set DEBUG_DIST = true, log the sizeRatio of a real face sitting comfortably
   in the oval, then of a phone playing a video, and adjust DIST_MIN/MAX.     */
const DIST_MIN           = 0.30;  // below → "too far"   (Rapprochez-vous)
const DIST_MAX           = 0.42;  // above → "too close" (Éloignez-vous un peu)
const CHECK_CENTER       = true;  // face centre must stay within CENTER_TOL of the frame centre (set DEBUG_DIST = true to verify cx/cy)
const CENTER_TOL         = 0.20;  // allowed offset of face center from frame center
const DIST_STABLE_FRAMES = 3;     // consecutive in-band frames before liveness starts
const DEBUG_DIST         = false; // logs sizeRatio / cx / cy twice a second

/* ── component ───────────────────────────────────────────────────────────── */

export default function LiveNewScreen({ route }) {
  const username      = useUserStore((s) => s.username);
  const { classroom } = route.params || {};

  const [facing,         setFacing]         = useState('front');
  const [users,          setUsers]          = useState([]);
  const [torch,          setTorch]          = useState(false);
  const [now,            setNow]            = useState(new Date());
  const [livenessStatus, setLivenessStatus] = useState('idle');

  const ws              = useRef(null);
  const cameraRef       = useRef(null);
  const facePresent     = useRef(false);
  const isConnecting    = useRef(false);
  const faceDebounce    = useRef(null);
  const usersClearTimer = useRef(null);
  const cooldownTimer   = useRef(null);

  // Preload audio players for instant, zero-latency playback
  const merciPlayer = useAudioPlayer(MERCI_SOUND);
  const echecPlayer = useAudioPlayer(ECHEC_SOUND);

  // Keep refs to players so WebSocket callbacks always access current instances
  const merciPlayerRef = useRef(merciPlayer);
  const echecPlayerRef = useRef(echecPlayer);

  useEffect(() => {
    merciPlayerRef.current = merciPlayer;
    echecPlayerRef.current = echecPlayer;
  }, [merciPlayer, echecPlayer]);

  // Liveness & single-frame lock refs
  const isLiveVerified  = useRef(false);
  const isProcessingRef = useRef(false);
  const hasBlinked      = useRef(false);
  const lastStatusRef   = useRef('idle');
  const distanceOk      = useRef(false);
  const stableFrames    = useRef(0);
  const holdUntil       = useRef(0);   // keeps a server-sent message visible for a moment
  const lastDebugLog    = useRef(0);

  const isFocused  = useIsFocused();
  const navigation = useNavigation();
  const { hasPermission, requestPermission } = useCameraPermission();
  const device    = useCameraDevice(facing);
  const checkType = getCheckType(classroom);
  const checkMeta = CHECK_TYPE_LABELS[checkType] ?? CHECK_TYPE_LABELS.morning_in;

  const updateLivenessUI = (nextStatus) => {
    if (lastStatusRef.current !== nextStatus) {
      lastStatusRef.current = nextStatus;
      setLivenessStatus(nextStatus);
    }
  };

  const isHeld = () => Date.now() < holdUntil.current;

  // Show a server verdict (spoof / distance) and keep it on screen for `ms`
  const showHeldStatus = (status, ms = 2500) => {
    holdUntil.current = Date.now() + ms;
    updateLivenessUI(status);
    setTimeout(() => {
      holdUntil.current = 0;
      if (!facePresent.current) updateLivenessUI('idle');
      else if (!isLiveVerified.current) updateLivenessUI('prompt_liveness');
    }, ms);
  };

  const resetLiveness = () => {
    isLiveVerified.current = false;
    hasBlinked.current     = false;
  };

  const playFeedbackAudio = (type) => {
    try {
      const targetPlayer = type === 'merci' ? merciPlayerRef.current : echecPlayerRef.current;
      const otherPlayer  = type === 'merci' ? echecPlayerRef.current : merciPlayerRef.current;

      // Pause the other clip if currently playing
      if (otherPlayer?.playing) {
        otherPlayer.pause();
      }

      if (targetPlayer) {
        targetPlayer.seekTo(0);
        targetPlayer.play();
      }
    } catch (e) {
      console.warn('Audio playback failed:', e);
    }
  };

  /* ── configure audio mode (plays through main speaker even in silent mode) ── */
  useEffect(() => {
    setAudioModeAsync({
      playsInSilentMode: true,
      allowsRecording: false,
      interruptionMode: 'doNotMix',
    }).catch((e) => console.warn('Audio mode config failed:', e));
  }, []);

  /* ── face detector ── */
  const { detectFaces, stopListeners } = useFaceDetector({
    performanceMode:    'accurate',
    landmarkMode:       'none',
    classificationMode: 'all',   // needed for the eye-open probabilities
    contourMode:        'none',
    minFaceSize:        0.15,
    trackingEnabled:    true,
  });

  const onFacesJS = useRef(
    Worklets.createRunOnJS((faceData) => {
      if (!faceData) {
        facePresent.current     = false;
        distanceOk.current      = false;
        stableFrames.current    = 0;
        isProcessingRef.current = false;
        resetLiveness();
        updateLivenessUI('idle');
        setUsers([]);

        if (usersClearTimer.current) {
          clearTimeout(usersClearTimer.current);
          usersClearTimer.current = null;
        }
        return;
      }

      facePresent.current = true;
      if (usersClearTimer.current) {
        clearTimeout(usersClearTimer.current);
        usersClearTimer.current = null;
      }

      const { leftEyeOpen, rightEyeOpen, sizeRatio, cx, cy } = faceData;

      if (DEBUG_DIST) {
        const t = Date.now();
        if (t - lastDebugLog.current > 500) {
          lastDebugLog.current = t;
          console.log(
            `📏 sizeRatio=${sizeRatio.toFixed(3)} cx=${cx.toFixed(2)} cy=${cy.toFixed(2)}`
          );
        }
      }

      // ── Distance / framing check ──
      let distStatus = 'ok';
      if (sizeRatio > DIST_MAX)       distStatus = 'too_close';
      else if (sizeRatio < DIST_MIN)  distStatus = 'too_far';
      else if (CHECK_CENTER && (Math.abs(cx - 0.5) > CENTER_TOL || Math.abs(cy - 0.5) > CENTER_TOL))
                                      distStatus = 'off_center';

      distanceOk.current   = distStatus === 'ok';
      stableFrames.current = distanceOk.current ? stableFrames.current + 1 : 0;

      // Pause new gesture checks while awaiting backend reply or during post-match cooldown
      if (isProcessingRef.current) return;

      if (!distanceOk.current) {
        resetLiveness();                       // drop any half-done blink
        if (!isHeld()) updateLivenessUI(distStatus);
        return;
      }

      // Require a few stable in-band frames before liveness starts
      if (stableFrames.current < DIST_STABLE_FRAMES) return;

      if (!isLiveVerified.current && !isHeld()) {
        updateLivenessUI('prompt_liveness');
      }

      // Natural blink: eyes closed, then open again
      if (leftEyeOpen < 0.25 && rightEyeOpen < 0.25) {
        hasBlinked.current = true;
      }
      const blinkPassed =
        hasBlinked.current && leftEyeOpen > 0.75 && rightEyeOpen > 0.75;

      if (!isLiveVerified.current && blinkPassed) {
        isLiveVerified.current = true;
        updateLivenessUI('verified');
      }
    })
  ).current;

  const frameProcessor = useFrameProcessor((frame) => {
    'worklet';
    const faces = detectFaces(frame);
    if (faces.length === 0) {
      onFacesJS(null);
      return;
    }
    const f = faces[0];
    const b = f.bounds;

    // Orientation-agnostic: face size relative to the short side of the frame
    const sizeRatio = Math.sqrt(b.width * b.height) / Math.min(frame.width, frame.height);
    // The camera buffer is landscape (e.g. 1280x720) but the face bounds come back in
    // portrait (upright) coordinates, so normalise by the portrait dimensions.
    // Dividing by frame.width / frame.height here put the centre at the wrong spot
    // (too high, and shifted to one side).
    const dispW = Math.min(frame.width, frame.height);
    const dispH = Math.max(frame.width, frame.height);
    const cx = (b.x + b.width  / 2) / dispW;
    const cy = (b.y + b.height / 2) / dispH;

    onFacesJS({
      leftEyeOpen:  f.leftEyeOpenProbability ?? 1,
      rightEyeOpen: f.rightEyeOpenProbability ?? 1,
      sizeRatio,
      cx,
      cy,
    });
  }, [detectFaces, onFacesJS]);

  /* ── permission ── */
  useEffect(() => {
    if (!hasPermission) requestPermission();
  }, []);

  /* ── clock tick ── */
  useEffect(() => {
    const tick = setInterval(() => setNow(new Date()), 60_000);
    return () => clearInterval(tick);
  }, []);

  /* ── cleanup ── */
  useEffect(() => {
    return () => {
      stopListeners();
      if (faceDebounce.current) clearTimeout(faceDebounce.current);
      if (usersClearTimer.current) clearTimeout(usersClearTimer.current);
      if (cooldownTimer.current) clearTimeout(cooldownTimer.current);
    };
  }, []);

  const fetchEmbeddings = async (silent = false) => {
    try {
      const resp = await api.post('/embeddings', {
        class_id:   classroom.id,
        class_name: classroom.name,
      });
      if (resp.data.status === 'success') {
        if (!silent) {
          Toast.show({
            type:           'success',
            text1:          resp.data.loaded + ' étudiants chargés',
            text2:          resp.data.excluded_penalized + ' étudiants exclus',
            position:       'top',
            visibilityTime: 3000,
          });
        }
      } else {
        if (!silent)
          Toast.show({ type: 'error', text1: resp.data.message, position: 'top', visibilityTime: 5000 });
      }
    } catch {
      if (!silent) {
        Toast.show({ type: 'error', text1: 'Erreur inattendue', position: 'top', visibilityTime: 3000 });
        navigation.goBack();
      }
    }
  };

  // First focus — show toast and goBack on error (silent = false)
  // Subsequent focuses — refresh quietly (silent = true)
  const isFirstFocus = useRef(true);

  useEffect(() => {
    if (!isFocused) return;
    fetchEmbeddings(!isFirstFocus.current);
    isFirstFocus.current = false;
  }, [isFocused]);

  /* ── Keep WS open for entire screen focus lifetime, auto-reconnect on drop ── */
  useEffect(() => {
    if (!isFocused) return;

    let reconnectTimer = null;
    let cancelled      = false;

    const openSocket = async () => {
      if (cancelled) return;
      if (isConnecting.current) return;
      isConnecting.current = true;

      if (ws.current && ws.current.readyState !== WebSocket.CLOSED) {
        ws.current.close();
      }

      const token = await SecureStore.getItemAsync('token');
      if (!token || cancelled) { isConnecting.current = false; return; }

      ws.current = new WebSocket(`wss://presensia.samtech.qzz.io/recognize?token=${token}`);

      ws.current.onopen = () => {
        isConnecting.current = false;
        console.log('🔌 WebSocket connected');
      };

      ws.current.onmessage = (event) => {
        try {
          const data = JSON.parse(event.data);
          const { status, message, users: matched } = data;

          if (status === 'spoof_detected') {
            playFeedbackAudio('echec');
            isProcessingRef.current = false;
            setUsers([]);
            resetLiveness();
            showHeldStatus('spoof', 2500);
            return;
          }

          // Server-side distance / framing verdict (not a spoof): ask the user to adjust
          if (DISTANCE_STATUSES.includes(status)) {
            isProcessingRef.current = false;
            setUsers([]);
            resetLiveness();
            showHeldStatus(status, 2000);
            return;
          }

          if (status === 'success') {
            setUsers(matched || []);
            if (matched && matched.length > 0) {
              playFeedbackAudio('merci');
              if (!cooldownTimer.current) {
                cooldownTimer.current = setTimeout(() => {
                  setUsers([]);
                  resetLiveness();
                  isProcessingRef.current = false;
                  updateLivenessUI(facePresent.current ? 'prompt_liveness' : 'idle');
                  cooldownTimer.current = null;
                }, 1500);
              }
            } else {
              resetLiveness();
              isProcessingRef.current = false;
              updateLivenessUI(facePresent.current ? 'prompt_liveness' : 'idle');
            }
          } else if (status === 'error') {
            isProcessingRef.current = false;
            Toast.show({ type: 'error', text1: '❌ ' + message, position: 'top', visibilityTime: 5000 });
            navigation.navigate('Home');
          }
        } catch (e) {
          isProcessingRef.current = false;
          console.error('❌ Failed to parse WS message:', e);
        }
      };

      ws.current.onerror = (e) => {
        isConnecting.current = false;
        console.error('❌ WebSocket error:', e.message);
      };

      ws.current.onclose = (e) => {
        isConnecting.current    = false;
        isProcessingRef.current = false;
        console.log('🔌 WebSocket closed — code:', e.code, 'reason:', e.reason);

        if (e.code !== 1000 && !cancelled) {
          console.log('🔄 Reconnecting in 1s...');
          reconnectTimer = setTimeout(openSocket, 1000);
        }
      };
    };

    openSocket();

    return () => {
      cancelled = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      ws.current?.close();
    };
  }, [isFocused]);

  /* ── Capture loop — sends strictly 1 frame per verification ── */
  useEffect(() => {
    if (!isFocused) return;

    const isSendingRef = { current: false };

    const interval = setInterval(async () => {
      if (!facePresent.current)                      return;
      if (!distanceOk.current)                       return;
      if (!isLiveVerified.current)                   return;
      if (isSendingRef.current)                      return;
      if (!cameraRef.current)                        return;
      if (ws.current?.readyState !== WebSocket.OPEN) return;

      isSendingRef.current    = true;
      isLiveVerified.current  = false;
      isProcessingRef.current = true;

      try {
        const snapshot = await cameraRef.current.takeSnapshot({
          quality: 80, skipMetadata: true,
        });

        // User may have moved during the snapshot
        if (!distanceOk.current) {
          isProcessingRef.current = false;
          return;
        }

        if (ws.current?.readyState !== WebSocket.OPEN) {
          isProcessingRef.current = false;
          return;
        }

        ws.current.send(JSON.stringify({
          classroom_id: classroom.id,
        }));

        const response = await fetch(`file://${snapshot.path}`);
        const blob     = await response.blob();
        ws.current.send(blob);

        console.log(`📤 Frame sent, size: ${blob.size} bytes`);
      } catch (e) {
        console.error('❌ Frame capture error:', e.message);
        isProcessingRef.current = false;
        if (facePresent.current) isLiveVerified.current = true;
      } finally {
        isSendingRef.current = false;
      }
    }, LOOP_TICK_MS);

    return () => clearInterval(interval);
  }, [isFocused]);

  /* ── render ── */
  if (!hasPermission) {
    return (
      <SafeAreaView style={s.container}>
        <Text style={{ color: '#fff', textAlign: 'center', marginTop: 40 }}>
          Permission caméra refusée
        </Text>
      </SafeAreaView>
    );
  }

  if (!device) {
    return (
      <SafeAreaView style={s.container}>
        <Text style={{ color: '#fff', textAlign: 'center', marginTop: 40 }}>
          Caméra non disponible
        </Text>
      </SafeAreaView>
    );
  }

  const activeLivenessUI = LIVENESS_UI[livenessStatus];

  return (
    <SafeAreaView style={s.container}>

      {isFocused && device && (
        <View style={s.cameraContainer}>
          <Camera
            ref={cameraRef}
            style={s.camera}
            device={device}
            isActive={true}
            frameProcessor={frameProcessor}
            torch={torch ? 'on' : 'off'}
            enableZoomGesture={false}
            zoom={device.neutralZoom}
            photo={true}
          />

          {/* Oval guide */}
          <View style={s.guideWrap} pointerEvents="none">
            <View
              style={[
                s.guideOval,
                {
                  borderColor:
                    livenessStatus === 'prompt_liveness' || livenessStatus === 'verified'
                      ? '#34D399'
                      : livenessStatus === 'spoof'
                      ? '#F87171'
                      : livenessStatus === 'idle'
                      ? 'rgba(255,255,255,0.5)'
                      : '#FBBF24',
                },
              ]}
            />
          </View>

          {livenessStatus !== 'idle' && activeLivenessUI && (
            <View
              pointerEvents="none"
              style={[
                s.livenessBadge,
                {
                  backgroundColor: activeLivenessUI.bg,
                  borderColor:     activeLivenessUI.border,
                },
              ]}
            >
              <MaterialCommunityIcons
                name={activeLivenessUI.icon}
                size={18}
                color={activeLivenessUI.border}
              />
              <Text style={[s.livenessText, { color: activeLivenessUI.color }]}>
                {activeLivenessUI.text}
              </Text>
            </View>
          )}
        </View>
      )}

      <View style={s.infoBar}>
        <View style={s.dateBlock}>
          <Text style={s.dateText}>{formatDate(now)}</Text>
          <Text style={s.timeText}>{formatTime(now)}</Text>
        </View>
        <View style={[s.checkPill, {
          backgroundColor: checkMeta.color + '22',
          borderColor:     checkMeta.color + '66',
        }]}>
          <MaterialCommunityIcons name={checkMeta.icon} size={14} color={checkMeta.color} />
          <Text style={[s.checkPillText, { color: checkMeta.color }]}>{checkMeta.label}</Text>
        </View>
      </View>

      <View style={s.usersWrap} pointerEvents="none">
        {users.map((name, idx) => (
          <View key={idx} style={s.userChip}>
            <MaterialCommunityIcons name="check-circle" size={16} color="#1D9E75" />
            <Text style={s.userChipText}>{name}</Text>
          </View>
        ))}
      </View>

      <View style={s.topControls}>
        <TouchableOpacity style={s.ctrlBtn} onPress={() => navigation.navigate('Classroom', { classroom })}>
          <MaterialCommunityIcons name="close" size={20} color="#fff" />
        </TouchableOpacity>
        <TouchableOpacity style={s.ctrlBtn} onPress={() => setTorch(v => !v)}>
          <MaterialCommunityIcons name={torch ? 'flashlight' : 'flashlight-off'} size={20} color="#fff" />
        </TouchableOpacity>
        <TouchableOpacity style={s.ctrlBtn} onPress={() => setFacing(f => f === 'back' ? 'front' : 'back')}>
          <MaterialCommunityIcons name="camera-flip" size={20} color="#fff" />
        </TouchableOpacity>
      </View>

    </SafeAreaView>
  );
}

/* ── styles ── */
const s = StyleSheet.create({
  container:       { flex: 1, paddingTop: 10, backgroundColor: '#000' },
  cameraContainer: { width: '100%', aspectRatio: 3 / 4, overflow: 'hidden', borderRadius: 12 },
  camera:          { flex: 1 },
  overlay:         { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, backgroundColor: 'rgba(0,0,0,0.35)' },
  infoBar:         { position: 'absolute', top: 80, left: 16, right: 16, flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', zIndex: 10 },
  dateBlock:       { gap: 2 },
  dateText:        { color: '#fff', fontSize: 13, fontWeight: '600', textTransform: 'capitalize' },
  timeText:        { color: 'rgba(255,255,255,0.7)', fontSize: 11 },
  checkPill:       { flexDirection: 'row', alignItems: 'center', gap: 5, borderWidth: 1, borderRadius: 20, paddingHorizontal: 10, paddingVertical: 5 },
  checkPillText:   { fontSize: 12, fontWeight: '700' },
  usersWrap:       { position: 'absolute', bottom: 200, left: 16, right: 16, flexDirection: 'row', flexWrap: 'wrap', gap: 8, justifyContent: 'center', zIndex: 10 },
  userChip:        { flexDirection: 'row', alignItems: 'center', gap: 6, backgroundColor: 'rgba(29,158,117,0.85)', borderRadius: 20, paddingHorizontal: 12, paddingVertical: 6 },
  userChipText:    { color: '#fff', fontWeight: '700', fontSize: 14 },
  topControls:     { position: 'absolute', top: 30, left: 5, flexDirection: 'row', gap: 10, zIndex: 10 },
  ctrlBtn:         { backgroundColor: '#00000088', padding: 10, borderRadius: 30 },
  livenessBadge:   {
    position: 'absolute',
    bottom: 18,
    alignSelf: 'center',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 14,
    paddingVertical: 9,
    borderRadius: 999,
    borderWidth: 1.5,
    zIndex: 12,
  },
  livenessText:    { fontSize: 13, fontWeight: '600' },
  guideWrap:       { ...StyleSheet.absoluteFillObject, justifyContent: 'center', alignItems: 'center' },
  // Narrower than before (was 58%) so a face that fits the oval lands inside the 0.30–0.42 band
  guideOval:       { width: '42%', aspectRatio: 0.78, borderRadius: 999, borderWidth: 3, borderStyle: 'dashed' },
});

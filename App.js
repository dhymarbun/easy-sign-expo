import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator, Alert, AppState, BackHandler, Image, PanResponder, PermissionsAndroid, Platform, SafeAreaView, ScrollView, StatusBar,
  StyleSheet, Text, TouchableOpacity, View, useWindowDimensions,
} from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Crypto from 'expo-crypto';
import * as DocumentPicker from 'expo-document-picker';
import * as FileSystem from 'expo-file-system/legacy';
import * as LocalAuthentication from 'expo-local-authentication';
import * as ScreenCapture from 'expo-screen-capture';
import * as SecureStore from 'expo-secure-store';
import * as Sharing from 'expo-sharing';
import * as ImageManipulator from 'expo-image-manipulator';
import * as ImagePicker from 'expo-image-picker';
import ReactNativeBlobUtil from 'react-native-blob-util';
import Pdf from 'react-native-pdf';
import SignatureScreen from 'react-native-signature-canvas';
import { WebView } from 'react-native-webview';
import { PDFDocument, degrees } from 'pdf-lib';
import {
  DEFAULT_SIG_WIDTH, REMOVE_PAPER_SOURCE, clamp, clampPlacement, getDrawOptions, getVisualPageSize,
} from './signing';

const STORE_KEY = 'easy-sign-signature-png-base64';
const PIN_KEY = 'easy-sign-pin-record-v1';
const PIN_LENGTH = 6;
const LOCK_GRACE_MS = 15000;
const MAX_PIN_ATTEMPTS = 5;
const LOCKOUT_DELAYS_MS = [30000, 60000, 300000, 900000];
const BLUE = '#0B5FA5';
const DANGER = '#B3261E';
// Android edge-to-edge draws the app under the status bar; push content below it.
const TOP_INSET = Platform.OS === 'android' ? (StatusBar.currentHeight || 0) : 0;
// ...and above the navigation bar (48dp is the tallest one, with three buttons).
const BOTTOM_INSET = Platform.OS === 'android' ? 48 : 0;
const MAX_SIGNATURE_SIDE = 1600;
const TOUCH_SLOP = 24; // extra grab area around the signature, for less steady hands
const NUDGE = 0.02; // one arrow press, as a fraction of the page

// ---------------------------------------------------------------- helpers

const stripDataUrl = (v) => String(v || '').replace(/^data:image\/[a-z0-9+.-]+;base64,/i, '');

// Read width/height from the PNG header (first 24 bytes) without decoding the image.
function getPngSize(base64) {
  if (!base64 || !base64.startsWith('iVBORw0KGgo') || base64.length < 32) return null;
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const bytes = [];
  for (let i = 0; i < 32; i += 4) {
    const c1 = alphabet.indexOf(base64[i]);
    const c2 = alphabet.indexOf(base64[i + 1]);
    const c3 = alphabet.indexOf(base64[i + 2]);
    const c4 = alphabet.indexOf(base64[i + 3]);
    if (c1 < 0 || c2 < 0 || c3 < 0 || c4 < 0) return null;
    bytes.push((c1 << 2) | (c2 >> 4), ((c2 & 15) << 4) | (c3 >> 2), ((c3 & 3) << 6) | c4);
  }
  const width = ((bytes[16] << 24) | (bytes[17] << 16) | (bytes[18] << 8) | bytes[19]) >>> 0;
  const height = ((bytes[20] << 24) | (bytes[21] << 16) | (bytes[22] << 8) | bytes[23]) >>> 0;
  return width && height ? { width, height } : null;
}

function measureImage(dataUrl) {
  return new Promise((resolve) => {
    Image.getSize(dataUrl, (width, height) => resolve({ width, height }), () => resolve(null));
  });
}

function guessImageMime(value) {
  const s = String(value || '').toLowerCase();
  if (s.endsWith('.jpg') || s.endsWith('.jpeg')) return 'image/jpeg';
  if (s.endsWith('.webp')) return 'image/webp';
  if (s.endsWith('.gif')) return 'image/gif';
  if (s.endsWith('.bmp')) return 'image/bmp';
  if (s.endsWith('.heic') || s.endsWith('.heif')) return 'image/heic';
  return 'image/png';
}

// Hidden-WebView canvas job: decode image, downscale, make photo paper transparent, trim transparent margins, re-encode PNG.
// (expo-image-manipulator goes through Glide on Android and drops the alpha channel.)
function buildImageProcessorHtml(dataUri, maxSide) {
  return `<!DOCTYPE html>
<html><head><meta name="viewport" content="width=device-width, initial-scale=1" /></head>
<body><script>
${REMOVE_PAPER_SOURCE}
(function () {
  function post(payload) {
    if (window.ReactNativeWebView) window.ReactNativeWebView.postMessage(JSON.stringify(payload));
  }
  var image = new Image();
  image.onload = function () {
    try {
      var sw = image.naturalWidth || image.width;
      var sh = image.naturalHeight || image.height;
      if (!sw || !sh) { post({ ok: false, error: 'Gambar ini tidak bisa dibaca. Silakan pilih gambar lain.' }); return; }
      var scale = Math.min(1, ${maxSide} / Math.max(sw, sh));
      var w = Math.max(1, Math.round(sw * scale));
      var h = Math.max(1, Math.round(sh * scale));
      var canvas = document.createElement('canvas');
      canvas.width = w; canvas.height = h;
      var ctx = canvas.getContext('2d');
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.clearRect(0, 0, w, h);
      ctx.drawImage(image, 0, 0, w, h);
      var pixels = ctx.getImageData(0, 0, w, h);
      var px = pixels.data;
      removePaper(px, w, h);
      ctx.putImageData(pixels, 0, 0);
      var left = w, top = h, right = -1, bottom = -1;
      for (var y = 0; y < h; y += 1) {
        for (var x = 0; x < w; x += 1) {
          if (px[(y * w + x) * 4 + 3] > 8) {
            if (x < left) left = x;
            if (x > right) right = x;
            if (y < top) top = y;
            if (y > bottom) bottom = y;
          }
        }
      }
      if (right < left || bottom < top) {
        post({ ok: false, error: 'Tanda tangan tidak ditemukan di foto ini. Gunakan foto yang jelas, dengan tinta gelap di kertas putih.' });
        return;
      }
      var pad = Math.max(1, Math.round(Math.min(w, h) * 0.01));
      left = Math.max(0, left - pad); top = Math.max(0, top - pad);
      right = Math.min(w - 1, right + pad); bottom = Math.min(h - 1, bottom + pad);
      var cw = right - left + 1, ch = bottom - top + 1;
      var out = document.createElement('canvas');
      out.width = cw; out.height = ch;
      out.getContext('2d').drawImage(canvas, left, top, cw, ch, 0, 0, cw, ch);
      var url = out.toDataURL('image/png');
      post({ ok: true, base64: url.slice(url.indexOf(',') + 1), width: cw, height: ch });
    } catch (err) {
      post({ ok: false, error: String((err && err.message) || err) });
    }
  };
  image.onerror = function () {
    post({ ok: false, error: 'Gambar ini tidak bisa dibuka. Silakan pilih gambar lain.' });
  };
  image.src = ${JSON.stringify(dataUri)};
})();
</script></body></html>`;
}

function ImageImportProcessor({ source, onDone, onError }) {
  const finished = useRef(false);
  const html = useMemo(() => buildImageProcessorHtml(source.dataUri, MAX_SIGNATURE_SIDE), [source.dataUri]);
  const finish = (cb, value) => {
    if (finished.current) return;
    finished.current = true;
    cb(value);
  };
  return (
    <View pointerEvents="none" importantForAccessibility="no-hide-descendants" style={styles.hiddenProcessor}>
      <WebView
        originWhitelist={['*']}
        source={{ html }}
        javaScriptEnabled
        domStorageEnabled={false}
        style={styles.hiddenWebView}
        onMessage={(e) => {
          let payload = null;
          try { payload = JSON.parse(e.nativeEvent.data); } catch (_) { /* ignore */ }
          if (payload && payload.ok && payload.base64) finish(onDone, payload);
          else finish(onError, (payload && payload.error) || 'Gambar ini tidak bisa diproses. Silakan pilih gambar lain.');
        }}
        onError={() => finish(onError, 'Gambar ini tidak bisa dibuka. Silakan pilih gambar lain.')}
        onHttpError={() => finish(onError, 'Gambar ini tidak bisa dibuka. Silakan pilih gambar lain.')}
      />
    </View>
  );
}

// ---------------------------------------------------------------- PIN helpers

// Random salt + SHA-256(salt + PIN). The PIN itself is never stored or logged.
function randomSalt() {
  const bytes = Crypto.getRandomBytes(16);
  return Array.from(bytes).map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function hashPin(pin, salt) {
  return Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, `${salt}:${pin}`);
}

// Length-independent comparison that does not stop at the first different character.
function timingSafeEqual(a, b) {
  const x = String(a || '');
  const y = String(b || '');
  const len = Math.max(x.length, y.length);
  let diff = x.length ^ y.length;
  for (let i = 0; i < len; i += 1) {
    diff |= (x.charCodeAt(i) || 0) ^ (y.charCodeAt(i) || 0);
  }
  return diff === 0;
}

async function readPinRecord() {
  const raw = await SecureStore.getItemAsync(PIN_KEY);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || !parsed.salt || !parsed.hash) return null;
    return {
      salt: String(parsed.salt),
      hash: String(parsed.hash),
      failedAttempts: Number(parsed.failedAttempts) || 0,
      lockoutUntil: Number(parsed.lockoutUntil) || 0,
    };
  } catch (_) {
    return null;
  }
}

async function writePinRecord(record) {
  await SecureStore.setItemAsync(PIN_KEY, JSON.stringify(record));
  return record;
}

async function createPinRecord(pin) {
  const salt = randomSalt();
  const hash = await hashPin(pin, salt);
  return writePinRecord({ salt, hash, failedAttempts: 0, lockoutUntil: 0 });
}

async function verifyPin(pin, record) {
  if (!record || !record.salt || !record.hash) return false;
  const hash = await hashPin(pin, record.salt);
  return timingSafeEqual(hash, record.hash);
}

// 5th wrong try -> 30s, 6th -> 1m, 7th -> 5m, 8th and later -> 15m.
function getLockoutDelayMs(failedAttempts) {
  if (failedAttempts < MAX_PIN_ATTEMPTS) return 0;
  const step = Math.min(failedAttempts - MAX_PIN_ATTEMPTS, LOCKOUT_DELAYS_MS.length - 1);
  return LOCKOUT_DELAYS_MS[step];
}

function getLockState(record) {
  const failedAttempts = record?.failedAttempts || 0;
  const lockoutUntil = record?.lockoutUntil || 0;
  const remainingMs = Math.max(0, lockoutUntil - Date.now());
  return {
    failedAttempts,
    lockoutUntil,
    remainingMs,
    lockedOut: remainingMs > 0,
    attemptsLeft: Math.max(0, MAX_PIN_ATTEMPTS - failedAttempts),
  };
}

async function registerFailedAttempt(record) {
  const failedAttempts = (record?.failedAttempts || 0) + 1;
  const delay = getLockoutDelayMs(failedAttempts);
  return writePinRecord({
    ...record,
    failedAttempts,
    lockoutUntil: delay ? Date.now() + delay : 0,
  });
}

async function clearFailedAttempts(record) {
  if (!record) return null;
  return writePinRecord({ ...record, failedAttempts: 0, lockoutUntil: 0 });
}

function isWeakPin(pin) {
  if (!new RegExp(`^\\d{${PIN_LENGTH}}$`).test(pin)) return true;
  if (/^(\d)\1+$/.test(pin)) return true;
  let ascending = true;
  let descending = true;
  for (let i = 1; i < pin.length; i += 1) {
    const step = Number(pin[i]) - Number(pin[i - 1]);
    if (step !== 1) ascending = false;
    if (step !== -1) descending = false;
  }
  return ascending || descending;
}

function formatCountdown(ms) {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

function useLockoutRemaining(lockoutUntil) {
  const [remaining, setRemaining] = useState(() => Math.max(0, (lockoutUntil || 0) - Date.now()));
  useEffect(() => {
    const target = lockoutUntil || 0;
    setRemaining(Math.max(0, target - Date.now()));
    if (!target || target <= Date.now()) return undefined;
    const timer = setInterval(() => {
      const left = Math.max(0, target - Date.now());
      setRemaining(left);
      if (left === 0) clearInterval(timer);
    }, 1000);
    return () => clearInterval(timer);
  }, [lockoutUntil]);
  return remaining;
}

async function deleteSignedPdfsFromCache() {
  try {
    const dir = FileSystem.cacheDirectory;
    if (!dir) return;
    const names = await FileSystem.readDirectoryAsync(dir);
    const signed = names.filter((name) => /_signed\.pdf$/i.test(name));
    await Promise.all(signed.map((name) => (
      FileSystem.deleteAsync(`${dir}${name}`, { idempotent: true }).catch(() => {})
    )));
  } catch (_) { /* cache cleanup is best effort */ }
}

// Copies a file into the phone's public Download folder.
async function copyToDownloads(uri, name) {
  if (Platform.Version >= 29) {
    // Android adds "(1)" by itself when the name is already taken.
    await ReactNativeBlobUtil.MediaCollection.copyToMediaStore({ name, parentFolder: '', mimeType: 'application/pdf' }, 'Download', uri);
    return;
  }
  const granted = await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.WRITE_EXTERNAL_STORAGE);
  if (granted !== PermissionsAndroid.RESULTS.GRANTED) throw new Error('Storage permission denied.');
  const uniqueName = name.replace(/\.pdf$/, `_${Date.now()}.pdf`); // never overwrite an older document
  const { fs } = ReactNativeBlobUtil;
  await fs.cp(uri.replace('file://', ''), `${fs.dirs.LegacyDownloadDir}/${uniqueName}`);
}

// ---------------------------------------------------------------- shared UI

function Button({ title, onPress, secondary = false, disabled = false, accessibilityLabel }) {
  return (
    <TouchableOpacity accessibilityRole="button" accessibilityLabel={accessibilityLabel || title} activeOpacity={0.8} disabled={disabled} onPress={onPress}
      style={[styles.button, secondary && styles.secondaryButton, disabled && styles.disabledButton]}>
      <Text style={[styles.buttonText, secondary && styles.secondaryButtonText]}>{title}</Text>
    </TouchableOpacity>
  );
}

function ScreenHeader({ title, onBack }) {
  // The phone's own back button does the same as "Kembali" instead of closing the app.
  useEffect(() => {
    if (!onBack) return undefined;
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => { onBack(); return true; });
    return () => subscription.remove();
  }, [onBack]);
  return (
    <View style={styles.header}>
      <StatusBar barStyle="dark-content" backgroundColor="#F7F9FC" />
      {onBack ? (
        <TouchableOpacity
          accessibilityRole="button"
          accessibilityLabel="Kembali"
          activeOpacity={0.7}
          hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
          onPress={onBack}
          style={styles.back}
        >
          <Text style={styles.backText}>‹ Kembali</Text>
        </TouchableOpacity>
      ) : null}
      <Text accessibilityRole="header" style={styles.headerTitle} numberOfLines={2}>{title}</Text>
    </View>
  );
}

// ---------------------------------------------------------------- PIN UI

function StartupScreen({ error, onRetry }) {
  return (
    <SafeAreaView style={styles.safe}>
      <StatusBar barStyle="dark-content" backgroundColor="#F7F9FC" />
      <View style={styles.startupBody}>
        {error ? (
          <>
            <Text style={styles.startupTitle}>Easy Sign tidak bisa dibuka</Text>
            <Text style={styles.startupText}>{error}</Text>
            <View style={styles.startupButton}>
              <Button title="Coba lagi" onPress={onRetry} />
            </View>
          </>
        ) : (
          <>
            <ActivityIndicator size="large" color={BLUE} />
            <Text style={styles.startupText}>Membuka Easy Sign…</Text>
          </>
        )}
      </View>
    </SafeAreaView>
  );
}

function PinKey({ label, onPress, disabled, style, textStyle, accessibilityLabel }) {
  return (
    <TouchableOpacity
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel || label}
      activeOpacity={0.7}
      disabled={disabled}
      onPress={onPress}
      style={[styles.pinKey, style, disabled && styles.disabledButton]}
    >
      <Text style={[styles.pinKeyText, textStyle]}>{label}</Text>
    </TouchableOpacity>
  );
}

function PinPad({ value, onChange, onComplete, error, busy = false, disabled = false }) {
  const locked = disabled || busy;
  const filled = value.length;
  const valueRef = useRef(value);
  valueRef.current = value;

  const press = (digit) => {
    const current = valueRef.current;
    if (locked || current.length >= PIN_LENGTH) return;
    const next = `${current}${digit}`;
    valueRef.current = next;
    onChange(next);
    if (next.length === PIN_LENGTH) onComplete(next);
  };

  const remove = () => {
    const current = valueRef.current;
    if (locked || current.length === 0) return;
    const next = current.slice(0, -1);
    valueRef.current = next;
    onChange(next);
  };

  return (
    <View style={styles.pinPad}>
      <View style={styles.pinDots} accessible accessibilityLabel={`${filled} dari ${PIN_LENGTH} angka sudah diisi`}>
        {Array.from({ length: PIN_LENGTH }).map((_, index) => (
          <View key={index} style={[styles.pinDot, index < filled && styles.pinDotFilled]} />
        ))}
      </View>
      <Text accessibilityLiveRegion="polite" style={styles.pinError}>{error || ' '}</Text>
      <View style={styles.keypad}>
        {['1', '2', '3', '4', '5', '6', '7', '8', '9'].map((digit) => (
          <PinKey
            key={digit}
            label={digit}
            accessibilityLabel={`Angka ${digit}`}
            onPress={() => press(digit)}
            disabled={locked}
          />
        ))}
        <View style={styles.pinKeySpacer} />
        <PinKey
          label="0"
          accessibilityLabel="Angka 0"
          onPress={() => press('0')}
          disabled={locked}
        />
        <PinKey
          label="Hapus"
          accessibilityLabel="Hapus angka terakhir"
          onPress={remove}
          disabled={locked || filled === 0}
          style={styles.pinKeyDelete}
          textStyle={styles.pinKeyDeleteText}
        />
      </View>
    </View>
  );
}

function PinSetup({ title, intro, onCancel, onDone }) {
  const [step, setStep] = useState('first');
  const [first, setFirst] = useState('');
  const [value, setValue] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const submit = async (pin) => {
    if (busy) return;
    if (step === 'first') {
      if (isWeakPin(pin)) {
        setValue('');
        setError('PIN itu terlalu mudah ditebak. Silakan pilih PIN lain.');
        return;
      }
      setFirst(pin);
      setValue('');
      setError('');
      setStep('second');
      return;
    }
    if (pin !== first) {
      setFirst('');
      setValue('');
      setStep('first');
      setError('Kedua PIN tidak sama. Silakan ulangi dari awal.');
      return;
    }
    setBusy(true);
    try {
      await onDone(pin);
    } catch (_) {
      setBusy(false);
      setFirst('');
      setValue('');
      setStep('first');
      setError('PIN tidak bisa disimpan. Silakan coba lagi.');
      Alert.alert('PIN tidak tersimpan', 'PIN tidak bisa disimpan di ponsel ini. Silakan coba lagi.');
    }
  };

  return (
    <SafeAreaView style={styles.safe}>
      <ScreenHeader title={title} onBack={busy ? undefined : onCancel} />
      <ScrollView contentContainerStyle={styles.pinScreen} keyboardShouldPersistTaps="handled">
        <Text style={styles.pinIntro}>
          {step === 'first' ? intro : 'Masukkan PIN yang sama sekali lagi.'}
        </Text>
        <PinPad
          value={value}
          onChange={(next) => { setValue(next); if (error) setError(''); }}
          onComplete={submit}
          error={error}
          busy={busy}
        />
        {busy ? <ActivityIndicator size="large" color={BLUE} style={styles.lockSpinner} /> : null}
      </ScrollView>
    </SafeAreaView>
  );
}

function LockScreen({ record, onUnlock, onResetPin, onErase }) {
  const [mode, setMode] = useState('pin');
  const [value, setValue] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const remaining = useLockoutRemaining(record?.lockoutUntil || 0);
  const lockedOut = remaining > 0;

  const submit = async (pin) => {
    if (busy) return;
    setBusy(true);
    try {
      const result = await onUnlock(pin);
      if (!result || !result.ok) {
        setValue('');
        if (result?.reason === 'locked') setError('Terlalu banyak salah. Mohon tunggu.');
        else if (result?.reason === 'error') setError('Terjadi kesalahan. Silakan coba lagi.');
        else {
          const left = Math.max(0, MAX_PIN_ATTEMPTS - (result?.record?.failedAttempts || 0));
          setError(left > 0 ? `PIN salah. Sisa ${left} kali percobaan.` : 'Terlalu banyak salah. Mohon tunggu.');
        }
      }
    } catch (_) {
      setValue('');
      setError('Terjadi kesalahan. Silakan coba lagi.');
    } finally {
      setBusy(false);
    }
  };

  const confirmErase = () => {
    Alert.alert(
      'Hapus semuanya?',
      'Tanda tangan yang tersimpan akan dihapus. Dokumen yang sudah dibagikan tetap aman. Aplikasi kembali ke awal dan PIN dimatikan. Ini tidak bisa dibatalkan.',
      [
        { text: 'Jangan hapus', style: 'cancel' },
        { text: 'Hapus semuanya', style: 'destructive', onPress: () => { onErase(); } },
      ],
    );
  };

  const offerErase = (message) => {
    Alert.alert(
      'Hapus data aplikasi?',
      `${message ? `${message}\n\n` : ''}Tanda tangan yang tersimpan akan dihapus. Dokumen yang sudah dibagikan tetap aman.`,
      [
        { text: 'Batal', style: 'cancel' },
        { text: 'Lanjutkan', style: 'destructive', onPress: confirmErase },
      ],
    );
  };

  const useDeviceLock = async () => {
    if (busy) return;
    setBusy(true);
    let level = LocalAuthentication.SecurityLevel.NONE;
    try {
      level = await LocalAuthentication.getEnrolledLevelAsync();
    } catch (_) {
      setBusy(false);
      offerErase('Kunci layar ponsel tidak bisa diperiksa.');
      return;
    }
    if (level === LocalAuthentication.SecurityLevel.NONE) {
      setBusy(false);
      offerErase('Ponsel ini belum memakai kunci layar.');
      return;
    }
    try {
      const result = await LocalAuthentication.authenticateAsync({
        promptMessage: 'Gunakan kunci layar ponsel',
        promptSubtitle: 'Pastikan ini memang Anda',
        cancelLabel: 'Batal',
        disableDeviceFallback: false,
      });
      setBusy(false);
      if (result?.success) setMode('reset');
      else offerErase('Kunci layar ponsel tidak berhasil dibuka.');
    } catch (_) {
      setBusy(false);
      offerErase('Kunci layar ponsel tidak bisa diperiksa.');
    }
  };

  const forgotPin = () => {
    Alert.alert(
      'Lupa PIN?',
      'Anda bisa memakai kunci layar ponsel untuk membuat PIN baru. Jika tidak berhasil, satu-satunya cara lain adalah menghapus data aplikasi.',
      [
        { text: 'Batal', style: 'cancel' },
        { text: 'Pakai kunci layar', onPress: useDeviceLock },
        { text: 'Hapus data aplikasi', style: 'destructive', onPress: () => offerErase('') },
      ],
    );
  };

  if (mode === 'reset') {
    return (
      <PinSetup
        title="PIN baru"
        intro={`Pilih PIN baru, ${PIN_LENGTH} angka. PIN ini diminta setiap kali aplikasi dibuka.`}
        onCancel={() => { setMode('pin'); setValue(''); setError(''); }}
        onDone={async (pin) => { await onResetPin(pin); }}
      />
    );
  }

  return (
    <SafeAreaView style={styles.safe}>
      <StatusBar barStyle="dark-content" backgroundColor="#F7F9FC" />
      <ScrollView contentContainerStyle={styles.lockBody} keyboardShouldPersistTaps="handled">
        <View style={styles.lockBadge}><Text style={styles.lockBadgeText}>🔒</Text></View>
        <Text style={styles.lockTitle}>Easy Sign terkunci</Text>
        <Text style={styles.lockSubtitle}>{lockedOut ? 'Terlalu banyak salah.' : 'Masukkan PIN untuk membuka.'}</Text>
        {lockedOut ? (
          <Text style={styles.lockCountdown}>Coba lagi dalam {formatCountdown(remaining)}</Text>
        ) : (
          <PinPad
            value={value}
            onChange={(next) => { setValue(next); if (error) setError(''); }}
            onComplete={submit}
            error={error}
            busy={busy}
          />
        )}
        {busy ? <ActivityIndicator size="large" color={BLUE} style={styles.lockSpinner} /> : null}
        <TouchableOpacity
          accessibilityRole="button"
          accessibilityLabel="Lupa PIN"
          activeOpacity={0.7}
          disabled={busy}
          hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
          onPress={forgotPin}
          style={styles.forgotButton}
        >
          <Text style={styles.forgotText}>Lupa PIN?</Text>
        </TouchableOpacity>
      </ScrollView>
    </SafeAreaView>
  );
}

function SecurityScreen({ record, onBack, onVerifyCurrent, onEnablePin, onChangePin, onDisablePin }) {
  const [mode, setMode] = useState('menu');
  const [value, setValue] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const remaining = useLockoutRemaining(record?.lockoutUntil || 0);
  const lockedOut = remaining > 0;
  const pinOn = !!record;

  const resetPrompt = (nextMode) => {
    setValue('');
    setError('');
    setMode(nextMode);
  };

  const submitCurrent = async (pin) => {
    if (busy) return;
    setBusy(true);
    try {
      const result = await onVerifyCurrent(pin);
      setValue('');
      if (!result || !result.ok) {
        if (result?.reason === 'locked') setError('Terlalu banyak salah. Mohon tunggu.');
        else if (result?.reason === 'error') setError('Terjadi kesalahan. Silakan coba lagi.');
        else {
          const left = Math.max(0, MAX_PIN_ATTEMPTS - (result?.record?.failedAttempts || 0));
          setError(left > 0 ? `PIN salah. Sisa ${left} kali percobaan.` : 'Terlalu banyak salah. Mohon tunggu.');
        }
        return;
      }
      setError('');
      if (mode === 'currentChange') {
        setMode('newPin');
      } else if (mode === 'currentDisable') {
        try {
          await onDisablePin();
          setMode('menu');
        } catch (_) {
          setError('PIN tidak bisa dimatikan. Silakan coba lagi.');
          Alert.alert('Kunci PIN tidak bisa dimatikan', 'Silakan coba lagi.');
        }
      }
    } catch (_) {
      setValue('');
      setError('Terjadi kesalahan. Silakan coba lagi.');
    } finally {
      setBusy(false);
    }
  };

  if (mode === 'enable') {
    return (
      <PinSetup
        title="Nyalakan kunci PIN"
        intro={`Pilih PIN, ${PIN_LENGTH} angka. PIN ini diminta setiap kali aplikasi dibuka.`}
        onCancel={() => resetPrompt('menu')}
        onDone={async (pin) => { await onEnablePin(pin); setMode('menu'); }}
      />
    );
  }

  if (mode === 'newPin') {
    return (
      <PinSetup
        title="PIN baru"
        intro={`Pilih PIN baru, ${PIN_LENGTH} angka. PIN ini diminta setiap kali aplikasi dibuka.`}
        onCancel={() => resetPrompt('menu')}
        onDone={async (pin) => { await onChangePin(pin); setMode('menu'); }}
      />
    );
  }

  if (mode === 'currentChange' || mode === 'currentDisable') {
    return (
      <SafeAreaView style={styles.safe}>
        <ScreenHeader title="PIN saat ini" onBack={() => resetPrompt('menu')} />
        <ScrollView contentContainerStyle={styles.pinScreen} keyboardShouldPersistTaps="handled">
          <Text style={styles.pinIntro}>
            {mode === 'currentChange'
              ? 'Masukkan PIN saat ini untuk menggantinya.'
              : 'Masukkan PIN saat ini untuk mematikan kunci.'}
          </Text>
          {lockedOut ? (
            <Text style={styles.lockCountdown}>Coba lagi dalam {formatCountdown(remaining)}</Text>
          ) : (
            <PinPad
              value={value}
              onChange={(next) => { setValue(next); if (error) setError(''); }}
              onComplete={submitCurrent}
              error={error}
              busy={busy}
            />
          )}
          {busy ? <ActivityIndicator size="large" color={BLUE} style={styles.lockSpinner} /> : null}
        </ScrollView>
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView style={styles.safe}>
      <ScreenHeader title="Keamanan" onBack={onBack} />
      <ScrollView contentContainerStyle={styles.setupContent}>
        <View style={[styles.securityStatus, pinOn ? styles.securityStatusOn : styles.securityStatusOff]}>
          <Text style={styles.securityStatusText}>{pinOn ? 'Kunci PIN menyala' : 'Kunci PIN mati'}</Text>
          <Text style={styles.securityStatusSub}>
            {pinOn ? 'PIN diperlukan untuk membuka Easy Sign.' : 'Siapa pun yang membuka aplikasi ini bisa melihat tanda tangan Anda.'}
          </Text>
        </View>
        {pinOn ? (
          <>
            <Button title="Ganti PIN" onPress={() => resetPrompt('currentChange')} />
            <Button title="Matikan kunci PIN" secondary onPress={() => resetPrompt('currentDisable')} />
          </>
        ) : (
          <Button title="Nyalakan kunci PIN" onPress={() => resetPrompt('enable')} />
        )}
        <Text style={styles.hint}>
          Jika lupa PIN, Anda bisa memakai kunci layar ponsel atau menghapus data aplikasi.
        </Text>
      </ScrollView>
    </SafeAreaView>
  );
}

// ---------------------------------------------------------------- app

export default function App() {
  const [signature, setSignature] = useState(null);
  const [signatureSize, setSignatureSize] = useState(null);
  const [screen, setScreen] = useState('home');
  const [pdfFile, setPdfFile] = useState(null);

  const [securityReady, setSecurityReady] = useState(false);
  const [securityError, setSecurityError] = useState(null);
  const [pinRecord, setPinRecord] = useState(null);
  const [unlocked, setUnlocked] = useState(false);

  const pinRecordRef = useRef(null);
  const suspendLockRef = useRef(0);
  const backgroundAtRef = useRef(null);

  const pinOn = !!pinRecord;

  const applyPinRecord = useCallback((next) => {
    pinRecordRef.current = next;
    setPinRecord(next);
  }, []);

  const loadSecurity = useCallback(async () => {
    setSecurityError(null);
    setSecurityReady(false);
    try {
      const stored = await readPinRecord();
      applyPinRecord(stored);
      setSecurityReady(true);
    } catch (_) {
      setSecurityError('Easy Sign tidak bisa membaca pengaturan keamanan.');
      Alert.alert('Pengaturan keamanan', 'Easy Sign tidak bisa membaca pengaturan keamanan. Silakan coba lagi.');
    }
  }, [applyPinRecord]);

  useEffect(() => {
    loadSecurity();
  }, [loadSecurity]);

  // Load the saved signature only after the PIN (if any) has been accepted.
  const signatureAllowed = securityReady && (!pinOn || unlocked);
  useEffect(() => {
    if (!signatureAllowed) return undefined;
    let active = true;
    AsyncStorage.getItem(STORE_KEY)
      .then(async (stored) => {
        if (!stored || !active) return;
        setSignature(stored);
        const size = getPngSize(stored) || (await measureImage(`data:image/png;base64,${stored}`));
        if (active && size) setSignatureSize(size);
      })
      .catch(() => {});
    return () => { active = false; };
  }, [signatureAllowed]);

  // Lock again after the app spent more than LOCK_GRACE_MS in the background.
  useEffect(() => {
    const subscription = AppState.addEventListener('change', (next) => {
      if (!pinRecordRef.current) return;
      if (next === 'background' || next === 'inactive') {
        if (suspendLockRef.current > 0) return;
        if (backgroundAtRef.current == null) backgroundAtRef.current = Date.now();
        return;
      }
      if (next === 'active') {
        const since = backgroundAtRef.current;
        backgroundAtRef.current = null;
        if (since == null) return;
        if (suspendLockRef.current > 0) return;
        if (Date.now() - since < LOCK_GRACE_MS) return;
        setUnlocked(false);
        setSignature(null);
        setSignatureSize(null);
        setPdfFile(null);
        setScreen('home');
      }
    });
    return () => subscription.remove();
  }, []);

  useEffect(() => {
    if (!securityReady) return;
    if (pinOn) ScreenCapture.preventScreenCaptureAsync().catch(() => {});
    else ScreenCapture.allowScreenCaptureAsync().catch(() => {});
  }, [securityReady, pinOn]);

  // The document picker and the share sheet send the app to the background.
  const withSuspendedLock = useCallback(async (task) => {
    suspendLockRef.current += 1;
    try {
      return await task();
    } finally {
      suspendLockRef.current = Math.max(0, suspendLockRef.current - 1);
      if (suspendLockRef.current === 0) backgroundAtRef.current = null;
    }
  }, []);

  const verifyCurrentPin = useCallback(async (pin) => {
    const current = pinRecordRef.current;
    if (!current) return { ok: false, reason: 'nopin' };
    if (getLockState(current).lockedOut) return { ok: false, reason: 'locked', record: current };
    let matched = false;
    try {
      matched = await verifyPin(pin, current);
    } catch (_) {
      Alert.alert('Pengaturan keamanan', 'PIN tidak bisa diperiksa. Silakan coba lagi.');
      return { ok: false, reason: 'error', record: current };
    }
    if (!matched) {
      try {
        const updated = await registerFailedAttempt(current);
        applyPinRecord(updated);
        return { ok: false, reason: 'wrong', record: updated };
      } catch (_) {
        Alert.alert('Pengaturan keamanan', 'Percobaan PIN tidak bisa dicatat. Silakan coba lagi.');
        return { ok: false, reason: 'error', record: current };
      }
    }
    try {
      applyPinRecord(await clearFailedAttempts(current));
    } catch (_) { /* the PIN was correct; do not block unlocking */ }
    return { ok: true, record: pinRecordRef.current };
  }, [applyPinRecord]);

  const handleUnlock = useCallback(async (pin) => {
    const result = await verifyCurrentPin(pin);
    if (result.ok) setUnlocked(true);
    return result;
  }, [verifyCurrentPin]);

  const setNewPin = useCallback(async (pin) => {
    const record = await createPinRecord(pin);
    applyPinRecord(record);
    setUnlocked(true);
  }, [applyPinRecord]);

  const disablePin = useCallback(async () => {
    await SecureStore.deleteItemAsync(PIN_KEY);
    applyPinRecord(null);
    setUnlocked(true);
  }, [applyPinRecord]);

  const eraseAll = useCallback(async () => {
    let signatureFailed = false;
    let pinFailed = false;
    try { await AsyncStorage.removeItem(STORE_KEY); } catch (_) { signatureFailed = true; }
    try { await SecureStore.deleteItemAsync(PIN_KEY); } catch (_) { pinFailed = true; }
    await deleteSignedPdfsFromCache();
    setSignature(null);
    setSignatureSize(null);
    setPdfFile(null);
    setScreen('home');
    if (pinFailed) {
      Alert.alert('PIN tidak bisa dimatikan', 'PIN masih menyala. Silakan coba lagi.');
      return;
    }
    applyPinRecord(null);
    setUnlocked(true);
    if (signatureFailed) {
      Alert.alert('Tanda tangan belum terhapus', 'Tanda tangan yang tersimpan tidak bisa dihapus. Silakan coba lagi.');
    }
  }, [applyPinRecord]);

  const signatureAspect = signatureSize && signatureSize.width > 0 && signatureSize.height > 0
    ? signatureSize.width / signatureSize.height
    : 3;

  const saveSignature = async (data, size) => {
    const base64 = stripDataUrl(data);
    if (!base64) throw new Error('No signature image data was received.');
    const resolved = size || getPngSize(base64) || (await measureImage(`data:image/png;base64,${base64}`));
    await AsyncStorage.setItem(STORE_KEY, base64);
    setSignature(base64);
    setSignatureSize(resolved || null);
    setScreen('home');
  };

  const openPdf = async () => {
    if (!signature) {
      Alert.alert('Tanda tangan belum ada', 'Tambahkan tanda tangan Anda dulu sebelum menandatangani dokumen.');
      return;
    }
    try {
      const result = await withSuspendedLock(() => DocumentPicker.getDocumentAsync({
        type: 'application/pdf', copyToCacheDirectory: true, multiple: false,
      }));
      if (result.canceled || !result.assets?.[0]) return;
      setPdfFile(result.assets[0]);
      setScreen('sign');
    } catch (_) { Alert.alert('Dokumen tidak bisa dibuka', 'Silakan coba lagi atau pilih PDF lain.'); }
  };

  if (!securityReady) return <StartupScreen error={securityError} onRetry={loadSecurity} />;

  // Only the lock screen is rendered while the PIN has not been accepted.
  if (pinOn && !unlocked) {
    return (
      <LockScreen
        record={pinRecord}
        onUnlock={handleUnlock}
        onResetPin={setNewPin}
        onErase={eraseAll}
      />
    );
  }

  if (screen === 'security') {
    return (
      <SecurityScreen
        record={pinRecord}
        onBack={() => setScreen('home')}
        onVerifyCurrent={verifyCurrentPin}
        onEnablePin={setNewPin}
        onChangePin={setNewPin}
        onDisablePin={disablePin}
      />
    );
  }

  if (screen === 'setup') {
    return (
      <SetupScreen
        onBack={() => setScreen('home')}
        onSave={saveSignature}
        withSuspendedLock={withSuspendedLock}
      />
    );
  }

  if (screen === 'sign' && pdfFile && signature) {
    return (
      <SignScreen
        file={pdfFile}
        signature={signature}
        signatureAspect={signatureAspect}
        onBack={() => setScreen('home')}
        withSuspendedLock={withSuspendedLock}
        deleteAfterShare={pinOn}
      />
    );
  }

  return (
    <SafeAreaView style={styles.safe}>
      <ScreenHeader title="Easy Sign" />
      <ScrollView contentContainerStyle={styles.homeContent}>
        <View style={styles.previewBox}>
          {signature
            ? <Image accessible accessibilityLabel="Tanda tangan Anda yang tersimpan" source={{ uri: `data:image/png;base64,${signature}` }} resizeMode="contain" style={styles.signaturePreview} />
            : <Text style={styles.muted}>Belum ada tanda tangan</Text>}
        </View>
        {signature ? <Button title="Tanda tangani dokumen" onPress={openPdf} /> : <Text style={styles.homeText}>Tambahkan tanda tangan Anda dulu. Cukup sekali saja.</Text>}
        <Button title={signature ? 'Ganti tanda tangan' : 'Tambah tanda tangan'} secondary={!!signature} onPress={() => setScreen('setup')} />
        <Button title={pinOn ? 'Kunci PIN: Menyala' : 'Kunci PIN: Mati'} secondary onPress={() => setScreen('security')} />
        <Text style={styles.hint}>Tanda tangan Anda hanya disimpan di ponsel ini.</Text>
      </ScrollView>
    </SafeAreaView>
  );
}

// ---------------------------------------------------------------- setup

function SetupScreen({ onBack, onSave, withSuspendedLock }) {
  const [mode, setMode] = useState(null);
  const [busy, setBusy] = useState(false);
  const [importSource, setImportSource] = useState(null);
  const [imported, setImported] = useState(null); // { base64, width, height } waiting for the user's OK
  const signatureRef = useRef(null);

  const importPhoto = async () => {
    if (busy) return;
    try {
      const result = await withSuspendedLock(() => ImagePicker.launchImageLibraryAsync({ mediaTypes: ['images'] }));
      if (result.canceled || !result.assets?.[0]) return;
      const asset = result.assets[0];
      const mime = asset.mimeType && /^image\//.test(asset.mimeType) ? asset.mimeType : guessImageMime(asset.fileName || asset.uri);
      setBusy(true);
      const base64 = await FileSystem.readAsStringAsync(asset.uri, { encoding: FileSystem.EncodingType.Base64 });
      setImportSource({ dataUri: `data:${mime};base64,${base64}`, uri: asset.uri, mime });
    } catch (_) {
      setBusy(false);
      Alert.alert('Foto tidak bisa dibuka', 'Silakan coba lagi atau pilih foto lain.');
    }
  };

  const handleImported = (result) => {
    setImportSource(null);
    setBusy(false);
    setImported(result);
  };

  const handleImportError = async (message) => {
    const request = importSource;
    setImportSource(null);
    try {
      // PNGs must go through the canvas path (it keeps transparency); other formats get one retry as PNG.
      if (!request || request.mime === 'image/png') throw new Error(message);
      const converted = await ImageManipulator.manipulateAsync(request.uri, [], { format: ImageManipulator.SaveFormat.PNG, base64: true });
      if (!converted.base64) throw new Error(message);
      setImportSource({ dataUri: `data:image/png;base64,${converted.base64}`, uri: converted.uri, mime: 'image/png' });
    } catch (_) {
      setBusy(false);
      Alert.alert('Foto ini tidak bisa dipakai', message);
    }
  };

  const save = async (data, size) => {
    setBusy(true);
    try { await onSave(data, size); }
    catch (_) { setBusy(false); Alert.alert('Tanda tangan tidak tersimpan', 'Silakan coba lagi.'); }
  };

  if (imported) {
    return (
      <SafeAreaView style={styles.safe}>
        <ScreenHeader title="Periksa tanda tangan" onBack={() => setImported(null)} />
        <ScrollView contentContainerStyle={styles.setupContent}>
          <Text style={styles.instructions}>Apakah tanda tangan Anda jelas dan lengkap? Kertas di foto sudah dihapus.</Text>
          <View style={styles.previewBox}>
            <Image accessible accessibilityLabel="Tanda tangan baru Anda" source={{ uri: `data:image/png;base64,${imported.base64}` }} resizeMode="contain" style={styles.signaturePreview} />
          </View>
          <Button title={busy ? 'Menyimpan…' : 'Ya, pakai ini'} onPress={() => save(imported.base64, imported)} disabled={busy} />
          <Button title="Tidak, ulangi" secondary onPress={() => setImported(null)} disabled={busy} />
        </ScrollView>
      </SafeAreaView>
    );
  }

  if (mode === 'draw') {
    return (
      <SafeAreaView style={styles.safe}>
        <ScreenHeader title="Gambar tanda tangan" onBack={() => setMode(null)} />
        <Text style={[styles.instructions, styles.signInstructions]}>Tulis tanda tangan Anda di kotak putih dengan jari.</Text>
        <View style={styles.signaturePad}>
          <SignatureScreen
            ref={signatureRef}
            onOK={(data) => save(data)}
            onEmpty={() => Alert.alert('Kotaknya masih kosong', 'Tulis tanda tangan Anda di kotak putih dulu.')}
            minWidth={1.5}
            maxWidth={4}
            autoClear={false}
            trimWhitespace
            descriptionText=""
            webStyle={`.m-signature-pad { box-shadow: none; border: none; } .m-signature-pad--body { border: none; } .m-signature-pad--footer { display: none; } body,html { width:100%; height:100%; }`}
          />
        </View>
        <View style={styles.controls}>
          <View style={styles.row}>
            <Button title="Ulangi" secondary onPress={() => signatureRef.current?.clearSignature()} disabled={busy} />
            <Button title={busy ? 'Menyimpan…' : 'Pakai ini'} onPress={() => signatureRef.current?.readSignature()} disabled={busy} />
          </View>
        </View>
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView style={styles.safe}>
      <ScreenHeader title="Tanda tangan saya" onBack={onBack} />
      <ScrollView contentContainerStyle={styles.setupContent}>
        <Text style={styles.instructions}>Bagaimana Anda ingin menambahkan tanda tangan?</Text>
        <Button title="Gambar dengan jari" onPress={() => setMode('draw')} disabled={busy} />
        <Button title="Pakai foto tanda tangan" secondary onPress={importPhoto} disabled={busy} />
        <Text style={styles.instructions}>Untuk foto: tanda tangan di kertas putih polos dengan pulpen gelap, lalu foto dari dekat di tempat terang. Kertasnya dihapus otomatis.</Text>
        {busy ? (
          <View style={styles.busyRow}>
            <ActivityIndicator size="large" color={BLUE} />
            <Text style={styles.muted}>Menyiapkan tanda tangan…</Text>
          </View>
        ) : null}
      </ScrollView>
      {importSource ? <ImageImportProcessor source={importSource} onDone={handleImported} onError={handleImportError} /> : null}
    </SafeAreaView>
  );
}

// ---------------------------------------------------------------- sign

function SignScreen({ file, signature, signatureAspect, onBack, withSuspendedLock, deleteAfterShare }) {
  const { width: screenWidth, height: screenHeight } = useWindowDimensions();
  const [page, setPage] = useState(1);
  const [placements, setPlacements] = useState({}); // page number -> { x, y, width }; x/y = center, fractions of the page
  const signedPages = Object.keys(placements); // integer keys, so always in page order
  const placed = placements[page] || null;
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [pdfDimensions, setPdfDimensions] = useState({ width: 595, height: 842 });
  const [pageSizes, setPageSizes] = useState(null);
  const pageCount = pageSizes?.length || 1;
  const [previewLayout, setPreviewLayout] = useState({ width: screenWidth - 28, height: 520 });
  const pdfUri = file.uri;
  const aspect = signatureAspect > 0 ? signatureAspect : 3;

  // Exact per-page sizes so the overlay lines up even when pages differ in size.
  useEffect(() => {
    let active = true;
    FileSystem.readAsStringAsync(pdfUri, { encoding: FileSystem.EncodingType.Base64 })
      .then((b64) => PDFDocument.load(b64, { ignoreEncryption: true }))
      .then((doc) => { if (active) setPageSizes(doc.getPages().map(getVisualPageSize)); })
      .catch(() => {});
    return () => { active = false; };
  }, [pdfUri]);

  // Where the (fit-to-frame) PDF page actually sits inside the preview frame.
  const pageRect = useMemo(() => {
    const frame = previewLayout;
    const size = pageSizes?.[page - 1] || pdfDimensions;
    if (!frame.width || !frame.height || !size.width || !size.height) {
      return { x: 0, y: 0, width: frame.width, height: frame.height };
    }
    const scale = Math.min(frame.width / size.width, frame.height / size.height);
    const width = size.width * scale;
    const height = size.height * scale;
    return { x: (frame.width - width) / 2, y: (frame.height - height) / 2, width, height };
  }, [previewLayout, pdfDimensions, pageSizes, page]);

  // Refs so the (created-once) PanResponder always sees fresh values.
  const placementRef = useRef(placed);
  const pageRectRef = useRef(pageRect);
  const aspectRef = useRef(aspect);
  const dragStart = useRef(null);
  const pageRef = useRef(page);
  pageRef.current = page;
  placementRef.current = placed;
  pageRectRef.current = pageRect;
  aspectRef.current = aspect;

  // Changes the signature on the current page only; null removes it.
  const updatePlaced = (update) => {
    const current = pageRef.current;
    setSaved(false);
    setPlacements(({ [current]: prev, ...others }) => {
      const next = update(prev);
      return next ? { ...others, [current]: next } : others;
    });
  };

  const place = (x, y) => {
    updatePlaced((prev) => clampPlacement(
      { x, y, width: prev?.width || DEFAULT_SIG_WIDTH }, pageRectRef.current, aspectRef.current,
    ));
  };

  // Touch anywhere: the signature jumps to the finger and follows it.
  // Touching the signature itself moves it without the jump.
  const panResponder = useMemo(() => PanResponder.create({
    onStartShouldSetPanResponder: () => true,
    onMoveShouldSetPanResponder: () => true,
    onPanResponderTerminationRequest: () => false,
    onShouldBlockNativeResponder: () => true,
    onPanResponderGrant: (event) => {
      const rect = pageRectRef.current;
      dragStart.current = null;
      if (!rect.width || !rect.height) return;
      const x = (event.nativeEvent.locationX - rect.x) / rect.width;
      const y = (event.nativeEvent.locationY - rect.y) / rect.height;
      const p = placementRef.current;
      if (p) {
        const halfW = (p.width * rect.width) / 2;
        const onSignature = Math.abs(x - p.x) * rect.width < halfW + TOUCH_SLOP
          && Math.abs(y - p.y) * rect.height < halfW / aspectRef.current + TOUCH_SLOP;
        if (onSignature) { dragStart.current = { x: p.x, y: p.y }; return; }
      }
      if (x < 0 || x > 1 || y < 0 || y > 1) return; // touched outside the page
      dragStart.current = { x, y };
      place(x, y);
    },
    onPanResponderMove: (_, g) => {
      const start = dragStart.current;
      const rect = pageRectRef.current;
      if (!start || (!g.dx && !g.dy)) return;
      place(start.x + g.dx / rect.width, start.y + g.dy / rect.height);
    },
    onPanResponderRelease: () => { dragStart.current = null; },
    onPanResponderTerminate: () => { dragStart.current = null; },
  }), []);

  const nudge = (dx, dy) => place(placed.x + dx, placed.y + dy);

  const resize = (delta) => {
    updatePlaced((prev) => (
      prev ? clampPlacement({ ...prev, width: clamp(prev.width + delta, 0.1, 0.7) }, pageRect, aspect) : prev
    ));
  };

  // Signs the PDF into the cache, then hands it to `deliver` (save or share).
  const sign = async (deliver) => {
    if (!signedPages.length) { Alert.alert('Taruh tanda tangan', 'Sentuh halaman di tempat tanda tangan, atau tekan "Taruhkan untuk saya".'); return; }
    setBusy(true);
    let outUri = null;
    try {
      const sourceBase64 = await FileSystem.readAsStringAsync(pdfUri, { encoding: FileSystem.EncodingType.Base64 });
      const pdfDoc = await PDFDocument.load(sourceBase64);
      const png = await pdfDoc.embedPng(signature);
      const pages = pdfDoc.getPages();
      signedPages.forEach((number) => {
        const target = pages[number - 1];
        const { angle, ...options } = getDrawOptions(target, placements[number], aspect);
        target.drawImage(png, { ...options, rotate: degrees(angle) });
      });
      const out = await pdfDoc.saveAsBase64({ dataUri: false });
      const safeName = (file.name || 'document.pdf').replace(/\.pdf$/i, '').replace(/[^a-z0-9_-]/gi, '_');
      const name = `${safeName}_signed.pdf`;
      outUri = `${FileSystem.cacheDirectory}${name}`;
      await FileSystem.writeAsStringAsync(outUri, out, { encoding: FileSystem.EncodingType.Base64 });
      await deliver(outUri, name);
    } catch (e) {
      Alert.alert('Dokumen tidak bisa ditandatangani', /encrypted/i.test(String(e?.message))
        ? 'PDF ini dikunci, jadi tidak bisa ditandatangani. Mintalah salinan yang tidak dikunci kepada pengirimnya.'
        : 'Silakan coba lagi atau pilih PDF lain.');
    } finally {
      setBusy(false);
      // With PIN lock on, do not leave the signed copy behind in the cache.
      if (deleteAfterShare && outUri) {
        FileSystem.deleteAsync(outUri, { idempotent: true }).catch(() => {});
      }
    }
  };

  const askWhatNext = (title, message) => {
    setSaved(true);
    Alert.alert(title, message, [
      { text: 'Tetap di sini', style: 'cancel' },
      { text: 'Ke halaman awal', onPress: onBack },
    ]);
  };

  const saveToPhone = () => sign(async (uri, name) => {
    try {
      await withSuspendedLock(() => copyToDownloads(uri, name));
    } catch (_) {
      Alert.alert('Dokumen tidak tersimpan', 'Silakan coba lagi, atau tekan "Bagikan" untuk mengirimnya.');
      return;
    }
    askWhatNext('Dokumen tersimpan', `Buka folder Download di ponsel Anda, lalu cari "${name.replace('.pdf', '')}".`);
  });

  const share = () => sign(async (uri) => {
    await withSuspendedLock(() => Sharing.shareAsync(uri, { mimeType: 'application/pdf', dialogTitle: 'Bagikan dokumen' }));
    askWhatNext('Dokumen sudah ditandatangani', 'Jika belum terkirim, pilih "Tetap di sini", lalu tekan "Bagikan" lagi atau "Simpan ke ponsel".');
  });

  const changePage = (next) => {
    if (next < 1 || next > pageCount) return;
    setPage(next);
  };

  const leave = () => {
    if (busy) return;
    if (!signedPages.length || saved) { onBack(); return; }
    Alert.alert('Keluar tanpa menyimpan?', 'Tanda tangan Anda belum disimpan di dokumen ini.', [
      { text: 'Tetap di sini', style: 'cancel' },
      { text: 'Keluar', style: 'destructive', onPress: onBack },
    ]);
  };

  const overlay = placed ? (() => {
    const w = pageRect.width * placed.width;
    const h = w / aspect;
    return {
      left: pageRect.x + placed.x * pageRect.width - w / 2,
      top: pageRect.y + placed.y * pageRect.height - h / 2,
      width: w,
      height: h,
    };
  })() : null;

  let instruction = 'Sentuh halaman di tempat Anda ingin tanda tangan.';
  if (placed) instruction = 'Geser tanda tangan dengan jari, atau pakai tombol di bawah.';
  else if (signedPages.length) instruction = `Sudah ada di halaman ${signedPages.join(', ')}. Sentuh halaman ini untuk menambah.`;

  return (
    <SafeAreaView style={styles.safe}>
      <ScreenHeader title={pageSizes ? `Halaman ${page} dari ${pageCount}` : 'Tanda tangani dokumen'} onBack={leave} />
      <Text accessibilityLiveRegion="polite" style={[styles.instructions, styles.signInstructions]}>{instruction}</Text>
      <View style={styles.pdfFrame} onLayout={(e) => setPreviewLayout({ width: e.nativeEvent.layout.width, height: e.nativeEvent.layout.height })}>
        {/* singlePage: only the current page is drawn, so the overlay always matches it. */}
        <Pdf
          key={`${previewLayout.width}x${previewLayout.height}`} // the native view does not refit when its size changes
          source={{ uri: pdfUri }}
          page={page}
          singlePage
          style={styles.pdf}
          fitPolicy={2}
          onLoadComplete={(_, path, size) => { if (size?.width && size?.height) setPdfDimensions(size); }}
          onError={() => Alert.alert('Dokumen tidak bisa ditampilkan', 'Silakan kembali dan pilih PDF lain.')}
        />
        {overlay ? (
          <View style={[styles.placedSignature, overlay]}>
            <Image source={{ uri: `data:image/png;base64,${signature}` }} resizeMode="contain" style={styles.placedImage} />
          </View>
        ) : null}
        <View {...panResponder.panHandlers} accessible accessibilityLabel={`Dokumen, halaman ${page} dari ${pageCount}`} style={StyleSheet.absoluteFill} />
      </View>
      <ScrollView style={{ flexGrow: 0, maxHeight: screenHeight * 0.3 }} contentContainerStyle={styles.controls}>
        {/* Fixed height, so the page does not shrink under the finger on the first touch. */}
        <View style={styles.signTools}>
          {placed ? (
            <>
              <View style={styles.row}>
                <Button title="←" accessibilityLabel="Geser ke kiri" secondary onPress={() => nudge(-NUDGE, 0)} />
                <Button title="↑" accessibilityLabel="Geser ke atas" secondary onPress={() => nudge(0, -NUDGE)} />
                <Button title="↓" accessibilityLabel="Geser ke bawah" secondary onPress={() => nudge(0, NUDGE)} />
                <Button title="→" accessibilityLabel="Geser ke kanan" secondary onPress={() => nudge(NUDGE, 0)} />
              </View>
              <View style={styles.row}>
                <Button title="Kecilkan" secondary onPress={() => resize(-0.04)} />
                <Button title="Besarkan" secondary onPress={() => resize(0.04)} />
                <Button title="Hapus" secondary onPress={() => updatePlaced(() => null)} />
              </View>
            </>
          ) : (
            <Button title="Taruhkan untuk saya" accessibilityLabel="Taruhkan tanda tangan di kanan bawah halaman ini" secondary onPress={() => place(0.75, 0.85)} />
          )}
        </View>
        {pageCount > 1 ? (
          <View style={styles.row}>
            <Button title="Sebelumnya" secondary onPress={() => changePage(page - 1)} disabled={page <= 1} />
            <Button title="Berikutnya" secondary onPress={() => changePage(page + 1)} disabled={page >= pageCount} />
          </View>
        ) : null}
      </ScrollView>
      <View style={styles.controls}>
        <View style={styles.row}>
          {Platform.OS === 'android' ? <Button title={busy ? 'Menyiapkan…' : 'Simpan ke ponsel'} onPress={saveToPhone} disabled={busy} /> : null}
          <Button title="Bagikan" secondary onPress={share} disabled={busy} />
        </View>
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: '#F7F9FC', paddingTop: TOP_INSET, paddingBottom: BOTTOM_INSET },
  header: { minHeight: 58, flexDirection: 'row', alignItems: 'center', paddingLeft: 16, paddingRight: 18, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: '#D8DEE8' },
  headerTitle: { fontSize: 24, fontWeight: '700', color: '#132238', flex: 1 },
  back: { minWidth: 64, minHeight: 48, paddingHorizontal: 8, justifyContent: 'center', marginRight: 8 },
  backText: { fontSize: 20, color: BLUE, fontWeight: '600' },
  homeContent: { padding: 20, gap: 16 },
  previewBox: { height: 160, borderWidth: 2, borderColor: '#687386', borderRadius: 16, backgroundColor: '#FFF', alignItems: 'center', justifyContent: 'center', padding: 12, marginBottom: 8 },
  signaturePreview: { width: '100%', height: '100%' }, muted: { fontSize: 19, color: '#344256' },
  button: { minHeight: 58, backgroundColor: BLUE, borderRadius: 14, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 12, paddingVertical: 12, flexGrow: 1 },
  buttonText: { color: '#FFF', fontSize: 20, fontWeight: '700', textAlign: 'center' },
  secondaryButton: { backgroundColor: '#FFF', borderWidth: 1.5, borderColor: BLUE }, secondaryButtonText: { color: BLUE }, disabledButton: { opacity: 0.4 },
  homeText: { fontSize: 20, lineHeight: 28, color: '#132238', textAlign: 'center' },
  hint: { textAlign: 'center', color: '#344256', fontSize: 17, lineHeight: 24, marginTop: 4 },
  setupContent: { padding: 20, gap: 14 }, instructions: { fontSize: 19, lineHeight: 27, color: '#132238' }, signInstructions: { paddingHorizontal: 16, paddingVertical: 8 },
  busyRow: { alignItems: 'center', gap: 8, marginTop: 8 },
  signaturePad: { flex: 1, marginHorizontal: 14, marginBottom: 16, borderWidth: 2, borderColor: '#687386', borderRadius: 14, overflow: 'hidden', backgroundColor: '#FFF' },
  pdfFrame: { flex: 1, marginHorizontal: 14, marginVertical: 4, backgroundColor: '#E5E9F0', borderWidth: 1, borderColor: '#C8D0DC', overflow: 'hidden', position: 'relative' },
  pdf: { flex: 1, width: '100%', height: '100%' },
  placedSignature: { position: 'absolute', borderWidth: 2, borderColor: '#2D79D6' }, placedImage: { width: '100%', height: '100%' },
  controls: { paddingHorizontal: 12, paddingTop: 4, paddingBottom: 4, gap: 8 }, row: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  signTools: { minHeight: 124, gap: 8 },
  hiddenProcessor: { position: 'absolute', left: -20, top: -20, width: 10, height: 10, opacity: 0.01, overflow: 'hidden' },
  hiddenWebView: { width: 10, height: 10 },

  startupBody: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 28, gap: 14 },
  startupTitle: { fontSize: 24, fontWeight: '700', color: '#132238', textAlign: 'center' },
  startupText: { fontSize: 18, lineHeight: 26, color: '#344256', textAlign: 'center' },
  startupButton: { alignSelf: 'stretch', marginTop: 12 },

  pinScreen: { paddingHorizontal: 20, paddingTop: 18, paddingBottom: 32, alignItems: 'center' },
  pinIntro: { fontSize: 19, lineHeight: 27, color: '#344256', textAlign: 'center', marginBottom: 10, maxWidth: 420 },
  pinPad: { width: '100%', maxWidth: 360, alignItems: 'center' },
  pinDots: { flexDirection: 'row', justifyContent: 'center', gap: 14, marginVertical: 16 },
  pinDot: { width: 22, height: 22, borderRadius: 11, borderWidth: 2, borderColor: BLUE },
  pinDotFilled: { backgroundColor: BLUE },
  pinError: { minHeight: 26, fontSize: 17, lineHeight: 24, fontWeight: '600', color: DANGER, textAlign: 'center', marginBottom: 10, paddingHorizontal: 8 },
  keypad: { width: '100%', flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between' },
  pinKey: { width: '31%', minHeight: 72, aspectRatio: 1.2, marginBottom: 12, borderRadius: 16, borderWidth: 2, borderColor: '#687386', backgroundColor: '#FFF', alignItems: 'center', justifyContent: 'center' },
  pinKeyText: { fontSize: 30, fontWeight: '700', color: '#132238' },
  pinKeyDelete: { backgroundColor: '#E9EEF6' },
  pinKeyDeleteText: { fontSize: 19, fontWeight: '700', color: BLUE },
  pinKeySpacer: { width: '31%', marginBottom: 12 },

  lockBody: { flexGrow: 1, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 20, paddingTop: 18, paddingBottom: 28 },
  lockBadge: { width: 84, height: 84, borderRadius: 42, backgroundColor: '#E4EFFA', alignItems: 'center', justifyContent: 'center', marginBottom: 12 },
  lockBadgeText: { fontSize: 40 },
  lockTitle: { fontSize: 26, fontWeight: '700', color: '#132238', textAlign: 'center' },
  lockSubtitle: { fontSize: 19, color: '#344256', textAlign: 'center', marginTop: 6, marginBottom: 8 },
  lockCountdown: { fontSize: 30, fontWeight: '700', color: DANGER, textAlign: 'center', marginVertical: 24 },
  lockSpinner: { marginTop: 8 },
  forgotButton: { minHeight: 52, paddingHorizontal: 20, alignItems: 'center', justifyContent: 'center', marginTop: 14 },
  forgotText: { fontSize: 19, fontWeight: '700', color: BLUE, textDecorationLine: 'underline' },

  securityStatus: { borderRadius: 16, borderWidth: 2, padding: 18, marginBottom: 8 },
  securityStatusOn: { backgroundColor: '#E4EFFA', borderColor: BLUE },
  securityStatusOff: { backgroundColor: '#FFF4E5', borderColor: '#B26A00' },
  securityStatusText: { fontSize: 22, fontWeight: '700', color: '#132238' },
  securityStatusSub: { fontSize: 17, lineHeight: 24, color: '#344256', marginTop: 4 },
});
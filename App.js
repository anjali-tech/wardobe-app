import { useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator, Alert, Image, KeyboardAvoidingView, Modal, Platform, Pressable,
  ScrollView, StyleSheet, Text, TextInput, useWindowDimensions, View,
} from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { StatusBar } from 'expo-status-bar';
import { Feather } from '@expo/vector-icons';
import * as ImagePicker from 'expo-image-picker';
import { ImageManipulator, SaveFormat } from 'expo-image-manipulator';
import { File, Paths } from 'expo-file-system';
import AsyncStorage from '@react-native-async-storage/async-storage';

// ───────────────────────── theme ─────────────────────────
const C = {
  bg: '#F4F3EF', surface: '#FFFFFF', ink: '#151515', sub: '#8B8A85', line: '#E7E5E0',
  soft: '#EDEBE6', green: '#2F7A4F', greenSoft: '#E6F1EA', red: '#B3261E', redSoft: '#FBEAE8',
};

// ───────────────────────── storage ─────────────────────────
// Photos are saved as JPEG files in the app's document folder (persists across restarts).
// The list of items is saved in AsyncStorage.
const K = { items: 'wardrobe.items', history: 'wardrobe.history', key: 'wardrobe.geminiKey', model: 'wardrobe.geminiModel' };
const MAX_HISTORY = 20;
const MAX_CANDIDATES = 24; // keeps each AI request small and fast

function dayLabel(ts) {
  const start = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const d = new Date(ts);
  const diff = Math.round((start(new Date()) - start(d)) / 86400000);
  if (diff === 0) return 'Today';
  if (diff === 1) return 'Yesterday';
  return d.toLocaleDateString('en-US', { day: 'numeric', month: 'short' });
}
const DEFAULT_MODEL = 'gemini-flash-latest';
const fileFor = (name) => new File(Paths.document, name);
const uriOf = (it) => fileFor(it.file).uri;

async function saveImage(srcUri) {
  const ref = await ImageManipulator.manipulate(srcUri).resize({ width: 512 }).renderAsync();
  const out = await ref.saveAsync({ compress: 0.7, format: SaveFormat.JPEG });
  const name = `item-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.jpg`;
  await new File(out.uri).move(fileFor(name));
  return name;
}

// ───────────────────────── Gemini (free tier) ─────────────────────────
const API = 'https://generativelanguage.googleapis.com/v1beta';

async function listFlashModels(key) {
  const r = await fetch(`${API}/models?pageSize=200`, { headers: { 'x-goog-api-key': key } });
  const data = await r.json();
  if (!r.ok) throw new Error(friendlyError(r.status, data));
  return (data.models || [])
    .filter((m) => m.supportedGenerationMethods?.includes('generateContent'))
    .map((m) => m.name.replace('models/', ''))
    .filter((n) => n.includes('flash') && !/image|tts|live|audio|embed|thinking|exp|preview/.test(n))
    .sort((a, b) => (b.includes('latest') - a.includes('latest')) || b.localeCompare(a));
}

function friendlyError(status, data) {
  const msg = data?.error?.message || `HTTP ${status}`;
  if (/API key not valid|API_KEY_INVALID/i.test(msg)) return 'Your Gemini API key is not valid. Check it in Settings.';
  if (status === 429) return 'Free AI limit reached for now. Wait a minute and try again.';
  if (status === 503) return 'The AI is busy right now. Try again in a moment.';
  return msg;
}

async function generate(key, model, parts) {
  const r = await fetch(`${API}/models/${encodeURIComponent(model)}:generateContent`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
    body: JSON.stringify({
      contents: [{ role: 'user', parts }],
      // note: newer Gemini models reject `temperature`, so it is not sent
      generationConfig: { responseMimeType: 'application/json' },
    }),
  });
  const data = await r.json().catch(() => ({}));
  return { ok: r.ok, status: r.status, data };
}

function parseAnswer(data) {
  const text = (data.candidates?.[0]?.content?.parts || [])
    .filter((p) => !p.thought).map((p) => p.text || '').join('');
  const json = text.match(/\{[\s\S]*\}/);
  if (!json) throw new Error(data.promptFeedback?.blockReason ? 'The AI declined this request.' : 'The AI gave an empty answer. Try again.');
  return JSON.parse(json[0]);
}

// ───────────────────────── app ─────────────────────────
export default function App() {
  return (
    <SafeAreaProvider>
      <Home />
    </SafeAreaProvider>
  );
}

function Home() {
  const { width } = useWindowDimensions();
  const [items, setItems] = useState([]);
  const itemsRef = useRef([]);
  const [loaded, setLoaded] = useState(false);
  const [type, setType] = useState('top');           // what I'm wearing
  const [tab, setTab] = useState('top');             // wardrobe tab
  const [today, setToday] = useState(null);
  const [rec, setRec] = useState(null);              // { id, reason }
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [apiKey, setApiKey] = useState(process.env.EXPO_PUBLIC_GEMINI_KEY || '');
  const [model, setModel] = useState(DEFAULT_MODEL);
  const [keyStatus, setKeyStatus] = useState('');
  const [history, setHistory] = useState([]);        // recent looks: { id, top, bottom, reason, at }
  const historyRef = useRef([]);
  const [tried, setTried] = useState([]);            // ids already suggested for today's piece

  const other = type === 'top' ? 'bottom' : 'top';

  useEffect(() => {
    (async () => {
      const [i, k, m, h] = await AsyncStorage.multiGet([K.items, K.key, K.model, K.history]);
      // drop entries whose photo file is gone
      const list = (i[1] ? JSON.parse(i[1]) : []).filter((it) => { try { return fileFor(it.file).exists; } catch { return true; } });
      itemsRef.current = list; setItems(list);
      if (h[1]) { historyRef.current = JSON.parse(h[1]); setHistory(historyRef.current); }
      if (k[1]) setApiKey(k[1]);
      if (m[1]) setModel(m[1]);
      setLoaded(true);
    })();
  }, []);

  const persist = async (updater) => {
    const next = updater(itemsRef.current);
    itemsRef.current = next; setItems(next);
    await AsyncStorage.setItem(K.items, JSON.stringify(next));
  };

  const saveHistory = (next) => {
    historyRef.current = next; setHistory(next);
    AsyncStorage.setItem(K.history, JSON.stringify(next)).catch(() => {});
  };
  // a photo file can be shared by the wardrobe and by saved looks: only delete it when nothing uses it
  const fileInUse = (name) =>
    itemsRef.current.some((i) => i.file === name) || historyRef.current.some((h) => h.top === name || h.bottom === name);
  const deleteIfUnused = (name) => { if (name && !fileInUse(name)) { try { fileFor(name).delete(); } catch {} } };

  const removeLook = (look) => Alert.alert('Remove this look?', '', [
    { text: 'Cancel', style: 'cancel' },
    { text: 'Remove', style: 'destructive', onPress: () => {
      saveHistory(historyRef.current.filter((h) => h.id !== look.id));
      deleteIfUnused(look.top); deleteIfUnused(look.bottom);
    } },
  ]);

  const reset = () => { setRec(null); setError(''); };
  const chooseType = (t) => { setType(t); setTried([]); reset(); if (today && today.type !== t) setToday(null); };

  // ── wardrobe ──
  const addToWardrobe = async () => {
    const res = await ImagePicker.launchImageLibraryAsync({ mediaTypes: ['images'], allowsMultipleSelection: true, quality: 1 });
    if (res.canceled) return;
    const added = [];
    for (const a of res.assets) added.push({ id: `${Date.now()}-${added.length}`, type: tab, file: await saveImage(a.uri), created: Date.now() });
    persist((cur) => [...added, ...cur]);
  };

  const removeItem = (it) => Alert.alert('Remove item?', 'This deletes it from your wardrobe.', [
    { text: 'Cancel', style: 'cancel' },
    { text: 'Remove', style: 'destructive', onPress: async () => {
      if (today?.id === it.id) setToday(null);
      if (rec?.id === it.id) setRec(null);
      await persist((cur) => cur.filter((x) => x.id !== it.id));
      deleteIfUnused(it.file); // keeps the photo if a saved look still shows it
    } },
  ]);

  const pickToday = (it) => { setType(it.type); setToday(it); setTried([]); reset(); };

  // ── capture ──
  const capture = async () => {
    const perm = await ImagePicker.requestCameraPermissionsAsync();
    if (!perm.granted) return Alert.alert('Camera access needed', 'Allow camera access in your phone settings.');
    const res = await ImagePicker.launchCameraAsync({ mediaTypes: ['images'], quality: 1 });
    if (res.canceled) return;
    const item = { id: `${Date.now()}`, type, file: await saveImage(res.assets[0].uri), created: Date.now() };
    setToday(item); setTried([]); reset();
    Alert.alert(`Add this ${type} to your wardrobe?`, '', [
      { text: 'Not now', style: 'cancel' },
      { text: 'Add', onPress: () => persist((cur) => [item, ...cur]) },
    ]);
  };

  // ── recommend ──
  const recommend = async () => {
    reset();
    const all = itemsRef.current.filter((i) => i.type === other);
    if (!all.length) return setError(`Add a few ${other}s to your wardrobe first.`);
    const key = apiKey.trim();
    if (!key) return setSettingsOpen(true);
    // pressing again shows a different piece; after every piece has been shown, start over
    let candidates = all.filter((i) => !tried.includes(i.id));
    let triedSoFar = tried;
    if (!candidates.length) { candidates = all; triedSoFar = []; }
    if (candidates.length > MAX_CANDIDATES) candidates = [...candidates].sort(() => Math.random() - 0.5).slice(0, MAX_CANDIDATES);
    setBusy(true);
    try {
      const img = async (it) => ({ inline_data: { mime_type: 'image/jpeg', data: await fileFor(it.file).base64() } });
      const parts = [
        { text: `You are a personal stylist. The first image is the ${type} I'm wearing today. After it come ${candidates.length} ${other}s from my wardrobe, numbered 0 to ${candidates.length - 1}. Photos may show a person or a whole outfit: look ONLY at the ${type} in my photo and ONLY at the ${other} in each option. Pick the ONE ${other} that pairs best with my ${type} (colour harmony, style, formality). Respond only with JSON: {"index": <number>, "reason": "<one short friendly sentence>"}` },
        { text: `My ${type}:` }, await img(today),
      ];
      for (let i = 0; i < candidates.length; i++) parts.push({ text: `${other} #${i}:` }, await img(candidates[i]));

      let res = await generate(key, model, parts);
      // model missing/retired or overloaded → find another free flash model and retry once
      if (!res.ok && [400, 404, 429, 503].includes(res.status) && !/API key/i.test(res.data?.error?.message || '')) {
        const alt = (await listFlashModels(key)).find((m) => m !== model);
        if (alt) {
          res = await generate(key, alt, parts);
          if (res.ok && res.status !== 429) { setModel(alt); AsyncStorage.setItem(K.model, alt); }
        }
      }
      if (!res.ok) throw new Error(friendlyError(res.status, res.data));

      const out = parseAnswer(res.data);
      const pick = candidates[Number(out.index)];
      if (!pick) throw new Error('The AI picked something that is not in your wardrobe. Try again.');
      const reason = String(out.reason || 'These two work well together.');
      setRec({ id: pick.id, reason });
      setTried([...triedSoFar, pick.id]);

      // save the pair to "Recent looks"
      const look = {
        id: `${Date.now()}`,
        top: type === 'top' ? today.file : pick.file,
        bottom: type === 'bottom' ? today.file : pick.file,
        reason,
        at: Date.now(),
      };
      const next = [look, ...historyRef.current];
      saveHistory(next.slice(0, MAX_HISTORY));
      next.slice(MAX_HISTORY).forEach((h) => { deleteIfUnused(h.top); deleteIfUnused(h.bottom); });
    } catch (e) {
      setError(String(e.message || e));
    } finally { setBusy(false); }
  };

  // ── settings ──
  const saveSettings = async () => {
    const key = apiKey.trim();
    await AsyncStorage.multiSet([[K.key, key], [K.model, model.trim() || DEFAULT_MODEL]]);
    if (!key) return setSettingsOpen(false);
    setKeyStatus('checking');
    try {
      const models = await listFlashModels(key);
      if (!models.includes(model.trim())) { setModel(models[0] || DEFAULT_MODEL); await AsyncStorage.setItem(K.model, models[0] || DEFAULT_MODEL); }
      setKeyStatus('ok');
      setTimeout(() => { setSettingsOpen(false); setKeyStatus(''); }, 700);
    } catch (e) { setKeyStatus(String(e.message || e)); }
  };

  // ── derived ──
  const recItem = items.find((i) => i.id === rec?.id);
  const topSlot = type === 'top' ? today : recItem;
  const bottomSlot = type === 'bottom' ? today : recItem;
  const list = items.filter((i) => i.type === tab);
  const counts = { top: items.filter((i) => i.type === 'top').length, bottom: items.filter((i) => i.type === 'bottom').length };
  const gap = 10, cols = 3, tile = (Math.min(width, 520) - 40 - gap * (cols - 1)) / cols;
  const dateLabel = new Date().toLocaleDateString('en-US', { weekday: 'long', day: 'numeric', month: 'short' });

  const Slot = ({ label, item, isSource }) => (
    <Pressable style={s.slot} onPress={isSource && !item ? capture : undefined}>
      {item ? <Image source={{ uri: uriOf(item) }} style={s.slotImg} /> : (
        <View style={s.slotEmpty}>
          <Feather name={isSource ? 'camera' : 'star'} size={22} color={C.sub} />
          <Text style={s.slotHint}>{isSource ? 'Add photo' : 'AI pick'}</Text>
        </View>
      )}
      <View style={[s.chip, !isSource && item && { backgroundColor: C.green }]}>
        <Text style={[s.chipText, !isSource && item && { color: '#fff' }]}>{label}</Text>
      </View>
    </Pressable>
  );

  return (
    <SafeAreaView style={s.safe} edges={['top']}>
      <StatusBar style="dark" />
      <ScrollView contentContainerStyle={s.main} showsVerticalScrollIndicator={false}>
        {/* header */}
        <View style={s.header}>
          <View>
            <Text style={s.eyebrow}>{dateLabel.toUpperCase()}</Text>
            <Text style={s.title}>Today's outfit</Text>
          </View>
          <Pressable style={s.iconBtn} onPress={() => setSettingsOpen(true)} hitSlop={8}>
            <Feather name="sliders" size={18} color={C.ink} />
          </Pressable>
        </View>

        {/* outfit card */}
        <View style={s.card}>
          <View style={s.slots}>
            <Slot label="Top" item={topSlot} isSource={type === 'top'} />
            <Slot label="Bottom" item={bottomSlot} isSource={type === 'bottom'} />
          </View>

          <View style={s.wearRow}>
            <Text style={s.wearLabel}>I'm wearing a</Text>
            <View style={s.segment}>
              {['top', 'bottom'].map((t) => (
                <Pressable key={t} onPress={() => chooseType(t)} style={[s.segBtn, type === t && s.segOn]}>
                  <Text style={[s.segText, type === t && s.segTextOn]}>{t === 'top' ? 'Top' : 'Bottom'}</Text>
                </Pressable>
              ))}
            </View>
          </View>

          <View style={s.actions}>
            <Pressable style={s.captureBtn} onPress={capture}>
              <Feather name="camera" size={20} color={C.ink} />
            </Pressable>
            <Pressable style={[s.primary, (!today || busy) && s.primaryOff]} disabled={!today || busy} onPress={recommend}>
              {busy ? <ActivityIndicator color="#fff" /> : (
                <>
                  <Feather name={rec ? 'refresh-cw' : 'zap'} size={16} color="#fff" />
                  <Text style={s.primaryText}>{rec ? `Show another ${other}` : `Recommend a ${other}`}</Text>
                </>
              )}
            </Pressable>
          </View>

          {!today && <Text style={s.hint}>Snap what you're wearing, or tap a piece from your wardrobe.</Text>}
          {rec && (
            <View style={[s.note, { backgroundColor: C.greenSoft }]}>
              <Feather name="check-circle" size={16} color={C.green} />
              <Text style={[s.noteText, { color: C.green }]}>{rec.reason}</Text>
            </View>
          )}
          {!!error && (
            <View style={[s.note, { backgroundColor: C.redSoft }]}>
              <Feather name="alert-circle" size={16} color={C.red} />
              <Text style={[s.noteText, { color: C.red }]}>{error}</Text>
            </View>
          )}
        </View>

        {/* wardrobe */}
        <View style={s.sectionHead}>
          <Text style={s.section}>Wardrobe</Text>
          <Text style={s.count}>{items.length} pieces</Text>
        </View>
        <View style={s.tabs}>
          {['top', 'bottom'].map((t) => (
            <Pressable key={t} onPress={() => setTab(t)} style={[s.tab, tab === t && s.tabOn]}>
              <Text style={[s.tabText, tab === t && s.tabTextOn]}>{t === 'top' ? 'Tops' : 'Bottoms'}  <Text style={s.tabCount}>{counts[t]}</Text></Text>
            </Pressable>
          ))}
        </View>

        <View style={[s.grid, { gap }]}>
          <Pressable style={[s.addTile, { width: tile, height: tile * 1.25 }]} onPress={addToWardrobe}>
            <Feather name="plus" size={22} color={C.sub} />
            <Text style={s.addText}>Add {tab}</Text>
          </Pressable>
          {list.map((it) => {
            const sel = today?.id === it.id, isRec = rec?.id === it.id;
            return (
              <Pressable key={it.id} onPress={() => pickToday(it)} onLongPress={() => removeItem(it)}
                style={[s.tile, { width: tile, height: tile * 1.25 }, sel && s.tileSel, isRec && s.tileRec]}>
                <Image source={{ uri: uriOf(it) }} style={s.tileImg} />
                {(sel || isRec) && (
                  <View style={[s.badge, isRec && { backgroundColor: C.green }]}>
                    <Feather name={isRec ? 'star' : 'check'} size={11} color="#fff" />
                  </View>
                )}
              </Pressable>
            );
          })}
        </View>
        {loaded && list.length === 0 && <Text style={s.empty}>No {tab}s yet. Add a few photos to get recommendations.</Text>}
        {list.length > 0 && <Text style={s.empty}>Tap to wear · Long-press to remove</Text>}

        {/* recent looks */}
        {history.length > 0 && (
          <>
            <View style={s.sectionHead}>
              <Text style={s.section}>Recent looks</Text>
              <Text style={s.count}>{history.length} saved</Text>
            </View>
            <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 12, paddingRight: 4 }}>
              {history.map((h) => (
                <Pressable key={h.id} style={s.look} onLongPress={() => removeLook(h)}>
                  <View style={s.lookPair}>
                    <Image source={{ uri: fileFor(h.top).uri }} style={s.lookImg} />
                    <Image source={{ uri: fileFor(h.bottom).uri }} style={s.lookImg} />
                  </View>
                  <Text style={s.lookDate}>{dayLabel(h.at)}</Text>
                  <Text style={s.lookReason} numberOfLines={2}>{h.reason}</Text>
                </Pressable>
              ))}
            </ScrollView>
            <Text style={s.empty}>Long-press a look to remove it</Text>
          </>
        )}
      </ScrollView>

      {/* settings sheet */}
      <Modal visible={settingsOpen} transparent animationType="slide" onRequestClose={() => setSettingsOpen(false)}>
        <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined} style={s.backdrop}>
          <Pressable style={{ flex: 1 }} onPress={() => setSettingsOpen(false)} />
          <View style={s.sheet}>
            <View style={s.grabber} />
            <Text style={s.sheetTitle}>AI settings</Text>
            <Text style={s.label}>Gemini API key</Text>
            <TextInput style={s.input} value={apiKey} onChangeText={(v) => { setApiKey(v); setKeyStatus(''); }}
              placeholder="Paste key from aistudio.google.com/apikey" placeholderTextColor={C.sub}
              secureTextEntry autoCapitalize="none" autoCorrect={false} />
            <Text style={s.label}>Model</Text>
            <TextInput style={s.input} value={model} onChangeText={setModel} placeholder={DEFAULT_MODEL}
              placeholderTextColor={C.sub} autoCapitalize="none" autoCorrect={false} />
            {keyStatus === 'ok' && <Text style={[s.status, { color: C.green }]}>✓ Key works</Text>}
            {!!keyStatus && keyStatus !== 'ok' && keyStatus !== 'checking' && <Text style={[s.status, { color: C.red }]}>{keyStatus}</Text>}
            <Pressable style={s.primary} onPress={saveSettings} disabled={keyStatus === 'checking'}>
              {keyStatus === 'checking' ? <ActivityIndicator color="#fff" /> : <Text style={s.primaryText}>Save & test</Text>}
            </Pressable>
          </View>
        </KeyboardAvoidingView>
      </Modal>
    </SafeAreaView>
  );
}

// ───────────────────────── styles ─────────────────────────
const s = StyleSheet.create({
  safe: { flex: 1, backgroundColor: C.bg },
  main: { padding: 20, paddingBottom: 48, width: '100%', maxWidth: 520, alignSelf: 'center' },

  header: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-end', marginTop: 8, marginBottom: 20 },
  eyebrow: { fontSize: 12, letterSpacing: 1.4, color: C.sub, fontWeight: '600' },
  title: { fontSize: 30, fontWeight: '700', color: C.ink, letterSpacing: -0.8, marginTop: 4 },
  iconBtn: { width: 42, height: 42, borderRadius: 21, backgroundColor: C.surface, alignItems: 'center', justifyContent: 'center', borderWidth: 1, borderColor: C.line },

  card: { backgroundColor: C.surface, borderRadius: 28, padding: 14, shadowColor: '#000', shadowOpacity: 0.06, shadowRadius: 24, shadowOffset: { width: 0, height: 8 }, elevation: 3 },
  slots: { flexDirection: 'row', gap: 10 },
  slot: { flex: 1, aspectRatio: 0.8, borderRadius: 20, backgroundColor: C.soft, overflow: 'hidden' },
  slotImg: { width: '100%', height: '100%' },
  slotEmpty: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 6 },
  slotHint: { fontSize: 13, color: C.sub, fontWeight: '500' },
  chip: { position: 'absolute', left: 10, top: 10, backgroundColor: 'rgba(255,255,255,0.92)', paddingHorizontal: 10, paddingVertical: 4, borderRadius: 99 },
  chipText: { fontSize: 11, fontWeight: '700', color: C.ink, letterSpacing: 0.3 },

  wearRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginTop: 16, paddingHorizontal: 4 },
  wearLabel: { fontSize: 15, color: C.ink, fontWeight: '500' },
  segment: { flexDirection: 'row', backgroundColor: C.soft, borderRadius: 99, padding: 3 },
  segBtn: { paddingVertical: 7, paddingHorizontal: 16, borderRadius: 99 },
  segOn: { backgroundColor: C.surface, shadowColor: '#000', shadowOpacity: 0.08, shadowRadius: 4, shadowOffset: { width: 0, height: 1 }, elevation: 1 },
  segText: { fontSize: 14, color: C.sub, fontWeight: '600' },
  segTextOn: { color: C.ink },

  actions: { flexDirection: 'row', gap: 10, marginTop: 16 },
  captureBtn: { width: 54, height: 54, borderRadius: 27, borderWidth: 1, borderColor: C.line, alignItems: 'center', justifyContent: 'center' },
  primary: { flex: 1, minHeight: 54, borderRadius: 27, backgroundColor: C.ink, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8 },
  primaryOff: { opacity: 0.3 },
  primaryText: { color: '#fff', fontSize: 16, fontWeight: '600' },
  hint: { fontSize: 13, color: C.sub, textAlign: 'center', marginTop: 12 },
  note: { flexDirection: 'row', gap: 8, alignItems: 'flex-start', borderRadius: 14, padding: 12, marginTop: 12 },
  noteText: { flex: 1, fontSize: 14, lineHeight: 20, fontWeight: '500' },

  sectionHead: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'baseline', marginTop: 32, marginBottom: 12 },
  section: { fontSize: 22, fontWeight: '700', color: C.ink, letterSpacing: -0.4 },
  count: { fontSize: 13, color: C.sub },
  tabs: { flexDirection: 'row', gap: 22, borderBottomWidth: 1, borderBottomColor: C.line, marginBottom: 14 },
  tab: { paddingVertical: 10, borderBottomWidth: 2, borderBottomColor: 'transparent', marginBottom: -1 },
  tabOn: { borderBottomColor: C.ink },
  tabText: { fontSize: 15, color: C.sub, fontWeight: '600' },
  tabTextOn: { color: C.ink },
  tabCount: { fontSize: 13, color: C.sub, fontWeight: '500' },

  grid: { flexDirection: 'row', flexWrap: 'wrap' },
  addTile: { borderRadius: 18, borderWidth: 1.5, borderColor: C.line, borderStyle: 'dashed', alignItems: 'center', justifyContent: 'center', gap: 6 },
  addText: { fontSize: 12, color: C.sub, fontWeight: '600' },
  tile: { borderRadius: 18, overflow: 'hidden', backgroundColor: C.soft, borderWidth: 2, borderColor: 'transparent' },
  tileSel: { borderColor: C.ink },
  tileRec: { borderColor: C.green },
  tileImg: { width: '100%', height: '100%' },
  badge: { position: 'absolute', right: 6, top: 6, width: 20, height: 20, borderRadius: 10, backgroundColor: C.ink, alignItems: 'center', justifyContent: 'center' },
  empty: { fontSize: 13, color: C.sub, textAlign: 'center', marginTop: 18 },

  look: { width: 168, backgroundColor: C.surface, borderRadius: 20, padding: 8, shadowColor: '#000', shadowOpacity: 0.05, shadowRadius: 12, shadowOffset: { width: 0, height: 4 }, elevation: 2 },
  lookPair: { flexDirection: 'row', gap: 6 },
  lookImg: { flex: 1, aspectRatio: 0.8, borderRadius: 14, backgroundColor: C.soft },
  lookDate: { fontSize: 12, fontWeight: '700', color: C.ink, marginTop: 8, marginHorizontal: 4 },
  lookReason: { fontSize: 12, lineHeight: 16, color: C.sub, marginTop: 2, marginHorizontal: 4, marginBottom: 4 },

  backdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.35)' },
  sheet: { backgroundColor: C.surface, borderTopLeftRadius: 28, borderTopRightRadius: 28, padding: 22, paddingBottom: 36 },
  grabber: { alignSelf: 'center', width: 40, height: 4, borderRadius: 2, backgroundColor: C.line, marginBottom: 16 },
  sheetTitle: { fontSize: 20, fontWeight: '700', color: C.ink, marginBottom: 16 },
  label: { fontSize: 13, color: C.sub, fontWeight: '600', marginBottom: 6 },
  input: { backgroundColor: C.bg, borderRadius: 14, padding: 14, fontSize: 15, color: C.ink, marginBottom: 14 },
  status: { fontSize: 13, marginBottom: 12, fontWeight: '500' },
});

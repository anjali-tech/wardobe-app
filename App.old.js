import { useEffect, useState } from 'react';
import {
  ActivityIndicator, Alert, Image, Modal, Pressable, SafeAreaView, ScrollView,
  StyleSheet, Text, TextInput, View,
} from 'react-native';
import { StatusBar } from 'expo-status-bar';
import * as ImagePicker from 'expo-image-picker';
import { ImageManipulator, SaveFormat } from 'expo-image-manipulator';
import { File, Paths } from 'expo-file-system';
import AsyncStorage from '@react-native-async-storage/async-storage';

const ITEMS_KEY = 'wardrobe.items';
const API_KEY = 'wardrobe.geminiKey';
const MODEL_KEY = 'wardrobe.geminiModel';
const DEFAULT_MODEL = 'gemini-flash-latest';

// ---------- storage: photos as files, list of items in AsyncStorage ----------
const fileFor = (name) => new File(Paths.document, name);
const uriOf = (item) => fileFor(item.file).uri;

async function saveImage(srcUri) {
  // shrink to 512px wide JPEG so storage + AI requests stay small
  const ref = await ImageManipulator.manipulate(srcUri).resize({ width: 512 }).renderAsync();
  const out = await ref.saveAsync({ compress: 0.7, format: SaveFormat.JPEG });
  const name = `item-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.jpg`;
  await new File(out.uri).move(fileFor(name));
  return name;
}

export default function App() {
  const [items, setItems] = useState([]); // {id, type:'top'|'bottom', file}
  const [type, setType] = useState('top'); // what I'm wearing today
  const [today, setToday] = useState(null); // item (may be unsaved: {file, unsaved:true})
  const [rec, setRec] = useState(null); // {id, reason}
  const [busy, setBusy] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [apiKey, setApiKey] = useState(process.env.EXPO_PUBLIC_GEMINI_KEY || '');
  const [model, setModel] = useState(DEFAULT_MODEL);

  const other = type === 'top' ? 'bottom' : 'top';

  useEffect(() => {
    (async () => {
      const [i, k, m] = await AsyncStorage.multiGet([ITEMS_KEY, API_KEY, MODEL_KEY]);
      if (i[1]) setItems(JSON.parse(i[1]));
      if (k[1]) setApiKey(k[1]);
      if (m[1]) setModel(m[1]);
    })();
  }, []);

  const persist = async (next) => {
    setItems(next);
    await AsyncStorage.setItem(ITEMS_KEY, JSON.stringify(next));
  };

  const chooseType = (t) => {
    setType(t); setRec(null);
    if (today && today.type !== t) setToday(null);
  };

  // ---------- add to wardrobe ----------
  const addToWardrobe = async (t) => {
    const res = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ['images'], allowsMultipleSelection: true, quality: 1,
    });
    if (res.canceled) return;
    const added = [];
    for (const a of res.assets) added.push({ id: `${Date.now()}-${added.length}`, type: t, file: await saveImage(a.uri) });
    persist([...added, ...items]);
  };

  const removeItem = (it) => Alert.alert('Remove this item?', '', [
    { text: 'Cancel', style: 'cancel' },
    { text: 'Remove', style: 'destructive', onPress: async () => {
      try { fileFor(it.file).delete(); } catch {}
      if (today?.id === it.id) setToday(null);
      if (rec?.id === it.id) setRec(null);
      persist(items.filter((x) => x.id !== it.id));
    } },
  ]);

  // ---------- capture today's item ----------
  const capture = async () => {
    const perm = await ImagePicker.requestCameraPermissionsAsync();
    if (!perm.granted) return Alert.alert('Camera permission is needed');
    const res = await ImagePicker.launchCameraAsync({ mediaTypes: ['images'], quality: 1 });
    if (res.canceled) return;
    const file = await saveImage(res.assets[0].uri);
    const item = { id: `${Date.now()}`, type, file };
    setToday(item); setRec(null);
    Alert.alert(`Save this ${type} to your wardrobe?`, '', [
      { text: 'No', style: 'cancel', onPress: () => setToday({ ...item, unsaved: true }) },
      { text: 'Save', onPress: () => persist([item, ...items]) },
    ]);
  };

  // ---------- recommend via Gemini (free tier) ----------
  const recommend = async () => {
    const candidates = items.filter((i) => i.type === other);
    if (!candidates.length) return Alert.alert(`Add some ${other}s to your wardrobe first`);
    if (!apiKey) return setSettingsOpen(true);
    setBusy(true); setRec(null);
    try {
      const img = async (it) => ({ inline_data: { mime_type: 'image/jpeg', data: await fileFor(it.file).base64() } });
      const parts = [
        { text: `You are a personal stylist. The first image is the ${type} I'm wearing today. Then ${candidates.length} ${other}s from my wardrobe follow, numbered 0 to ${candidates.length - 1}. Pick the ONE ${other} that goes best with my ${type} (colour, style, occasion). Reply as JSON: {"index": number, "reason": "one short sentence"}.` },
        { text: `My ${type}:` }, await img(today),
      ];
      for (let i = 0; i < candidates.length; i++) parts.push({ text: `${other} #${i}:` }, await img(candidates[i]));

      const r = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`,
        { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ contents: [{ parts }], generationConfig: { responseMimeType: 'application/json' } }) },
      );
      const data = await r.json();
      if (!r.ok) throw new Error(data.error?.message || `HTTP ${r.status}`);
      const out = JSON.parse(data.candidates[0].content.parts.map((p) => p.text || '').join(''));
      const pick = candidates[out.index];
      if (!pick) throw new Error('Unexpected answer from AI');
      setRec({ id: pick.id, reason: out.reason });
    } catch (e) {
      Alert.alert('Recommendation failed', String(e.message || e));
    } finally { setBusy(false); }
  };

  const saveSettings = async () => {
    await AsyncStorage.multiSet([[API_KEY, apiKey.trim()], [MODEL_KEY, model.trim() || DEFAULT_MODEL]]);
    setSettingsOpen(false);
  };

  const recItem = items.find((i) => i.id === rec?.id);

  const Grid = ({ t }) => {
    const list = items.filter((i) => i.type === t);
    return (
      <View style={s.card}>
        <View style={s.row}>
          <Text style={s.h2}>{t === 'top' ? 'Tops' : 'Bottoms'}</Text>
          <Pressable style={s.btn} onPress={() => addToWardrobe(t)}><Text>+ Add</Text></Pressable>
        </View>
        {list.length === 0 ? <Text style={s.muted}>No {t}s yet.</Text> : (
          <View style={s.grid}>
            {list.map((it) => (
              <Pressable key={it.id}
                onPress={() => { setType(t); setToday(it); setRec(null); }}
                onLongPress={() => removeItem(it)}
                style={[s.thumb, today?.id === it.id && s.sel, rec?.id === it.id && s.recd]}>
                <Image source={{ uri: uriOf(it) }} style={s.img} />
              </Pressable>
            ))}
          </View>
        )}
      </View>
    );
  };

  return (
    <SafeAreaView style={s.safe}>
      <StatusBar style="dark" />
      <ScrollView contentContainerStyle={s.main}>
        <View style={s.row}>
          <Text style={s.h1}>My Wardrobe</Text>
          <Pressable onPress={() => setSettingsOpen(true)}><Text style={{ fontSize: 22 }}>⚙️</Text></Pressable>
        </View>

        {/* TODAY */}
        <View style={s.card}>
          <Text style={s.h2}>Today I'm wearing</Text>
          <View style={[s.row, { justifyContent: 'flex-start', gap: 8, marginVertical: 10 }]}>
            {['top', 'bottom'].map((t) => (
              <Pressable key={t} onPress={() => chooseType(t)} style={[s.btn, type === t && s.btnOn]}>
                <Text style={type === t && { color: '#fff' }}>{t === 'top' ? 'Top' : 'Bottom'}</Text>
              </Pressable>
            ))}
          </View>
          <View style={[s.row, { justifyContent: 'flex-start', gap: 12 }]}>
            <View style={s.slot}>
              {today ? <Image source={{ uri: uriOf(today) }} style={s.img} /> : <Text style={s.muted}>No photo</Text>}
            </View>
            <View style={[s.slot, recItem && { borderColor: '#2e7d32', borderStyle: 'solid' }]}>
              {recItem ? <Image source={{ uri: uriOf(recItem) }} style={s.img} /> : <Text style={s.muted}>?</Text>}
            </View>
          </View>
          <Pressable style={[s.btn, { marginTop: 12, alignItems: 'center' }]} onPress={capture}>
            <Text>📷 Capture {type}</Text>
          </Pressable>
          <Text style={[s.muted, { marginVertical: 8 }]}>…or tap an item below. Long-press to remove.</Text>
          <Pressable style={[s.primary, (!today || busy) && { opacity: 0.4 }]} disabled={!today || busy} onPress={recommend}>
            {busy ? <ActivityIndicator color="#fff" /> : <Text style={s.primaryText}>Recommend a {other}</Text>}
          </Pressable>
          {rec && <Text style={{ marginTop: 10 }}>✨ {rec.reason}</Text>}
        </View>

        <Grid t="top" />
        <Grid t="bottom" />
      </ScrollView>

      <Modal visible={settingsOpen} transparent animationType="fade" onRequestClose={() => setSettingsOpen(false)}>
        <View style={s.backdrop}>
          <View style={s.card}>
            <Text style={s.h2}>Settings</Text>
            <Text style={[s.muted, { marginTop: 8 }]}>Gemini API key (free at aistudio.google.com/apikey)</Text>
            <TextInput style={s.input} value={apiKey} onChangeText={setApiKey} placeholder="AIza..." secureTextEntry autoCapitalize="none" />
            <Text style={s.muted}>Model</Text>
            <TextInput style={s.input} value={model} onChangeText={setModel} placeholder={DEFAULT_MODEL} autoCapitalize="none" />
            <Pressable style={s.primary} onPress={saveSettings}><Text style={s.primaryText}>Save</Text></Pressable>
          </View>
        </View>
      </Modal>
    </SafeAreaView>
  );
}

const s = StyleSheet.create({
  safe: { flex: 1, backgroundColor: '#fafafa' },
  main: { padding: 16, paddingTop: 48 },
  row: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  h1: { fontSize: 24, fontWeight: '700', marginBottom: 12 },
  h2: { fontSize: 16, fontWeight: '600' },
  muted: { color: '#777', fontSize: 13 },
  card: { backgroundColor: '#fff', borderRadius: 14, borderWidth: 1, borderColor: '#e5e5e5', padding: 14, marginBottom: 14 },
  btn: { borderWidth: 1, borderColor: '#ddd', borderRadius: 10, paddingVertical: 8, paddingHorizontal: 14 },
  btnOn: { backgroundColor: '#111', borderColor: '#111' },
  primary: { backgroundColor: '#111', borderRadius: 12, padding: 14, alignItems: 'center' },
  primaryText: { color: '#fff', fontWeight: '600', fontSize: 16 },
  slot: { width: 110, height: 110, borderRadius: 12, borderWidth: 2, borderColor: '#ddd', borderStyle: 'dashed', alignItems: 'center', justifyContent: 'center', overflow: 'hidden' },
  grid: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 10 },
  thumb: { width: 76, height: 76, borderRadius: 10, overflow: 'hidden', borderWidth: 2, borderColor: 'transparent', backgroundColor: '#eee' },
  sel: { borderColor: '#111' },
  recd: { borderColor: '#2e7d32', borderWidth: 3 },
  img: { width: '100%', height: '100%' },
  input: { borderWidth: 1, borderColor: '#ddd', borderRadius: 8, padding: 10, marginTop: 4, marginBottom: 10 },
  backdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.4)', justifyContent: 'center', padding: 24 },
});

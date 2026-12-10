import { StyleSheet } from "react-native";

export const C = { bg: "#080C18", card: "#10182C", ink: "#EEF2FF", soft: "#B8C2E0", faint: "#8A95B8", line: "rgba(255,255,255,0.16)", sapphire: "#315CF5", violet: "#875CFF", cyan: "#00CFE8", coral: "#FF7185", mint: "#00CFA6" };

export const s = StyleSheet.create({
  screen: { flex: 1, backgroundColor: C.bg },
  center: { flex: 1, justifyContent: "center", padding: 20 },
  card: { backgroundColor: C.card, borderRadius: 24, borderWidth: 1, borderColor: C.line, padding: 24, gap: 14 },
  brand: { flexDirection: "row", alignItems: "center", gap: 10 },
  logo: { width: 40, height: 40, borderRadius: 12 },
  brandText: { color: C.ink, fontSize: 22, fontWeight: "800" },
  h1: { color: C.ink, fontSize: 24, fontWeight: "800" },
  p: { color: C.soft, fontSize: 15, lineHeight: 21 },
  label: { color: C.ink, fontSize: 14, fontWeight: "600" },
  input: { height: 48, borderRadius: 14, borderWidth: 1, borderColor: C.line, paddingHorizontal: 14, color: C.ink, fontSize: 16, backgroundColor: "rgba(8,12,24,0.6)" },
  button: { height: 48, borderRadius: 14, alignItems: "center", justifyContent: "center", backgroundColor: C.sapphire },
  buttonText: { color: "#fff", fontSize: 16, fontWeight: "700" },
  ghost: { height: 46, borderRadius: 14, alignItems: "center", justifyContent: "center", borderWidth: 1, borderColor: C.line },
  ghostText: { color: C.ink, fontSize: 15, fontWeight: "600" },
  problem: { color: C.coral, fontSize: 14 },
  row: { flexDirection: "row", alignItems: "center", gap: 12 },
  faint: { color: C.faint, fontSize: 13 },
});

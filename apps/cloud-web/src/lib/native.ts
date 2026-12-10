/**
 * Running inside the SampMail desktop app (apps/desktop, Tauri) or mobile app (apps/mobile, React Native)?
 * Both set window.SampMailApp before the page's own scripts run.
 */
export interface NativeApp { platform: "desktop" | "ios" | "android"; version?: string; /** Mobile: hands a file to the phone's share sheet / Files. */ save?: (name: string, type: string, base64: string) => void; /** Mobile: opens the app's own settings (server, App lock). */ settings?: () => void }

export function nativeApp(): NativeApp | null {
  if (typeof window === "undefined") return null;
  return (window as unknown as { SampMailApp?: NativeApp }).SampMailApp ?? null;
}

/** Saves a downloaded file: through the mobile app's share sheet when inside it, otherwise as a browser download. */
export async function saveFile(blob: Blob, filename: string) {
  const app = nativeApp();
  if (app?.save) {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let bin = ""; for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    app.save(filename, blob.type || "application/octet-stream", btoa(bin));
    return;
  }
  const u = URL.createObjectURL(blob); const link = document.createElement("a");
  link.href = u; link.download = filename; link.click(); setTimeout(() => URL.revokeObjectURL(u), 10_000);
}

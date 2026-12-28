// 麥克風與喇叭: which ones calls use, and a way to see and hear that they work.
import { CallAudio, choose, type Device, listDevices } from "./call-audio";
import { openDialog } from "./dialog";
import { el } from "./dom";

/** Opens the dialog, for the call that is going on (its sound is `running`) or before one. */
export function chooseDevices(running?: CallAudio): void {
  const audio = running ?? new CallAudio(() => {});
  const { dialog } = openDialog("麥克風與喇叭", "完成", () => {
    clearInterval(timer);
    navigator.mediaDevices.removeEventListener("devicechange", refresh);
    if (!running) void audio.close();
  });

  const picker = (kind: "microphone" | "speaker", text: string) => {
    const select = el("select");
    select.setAttribute("aria-label", text);
    select.addEventListener("change", () => {
      choose(kind, select.value);
      void audio.useDevices().catch((e) => console.warn("changing devices failed", e)).then(refresh);
    });
    dialog.append(el("div", "device-title", text), select);
    return select;
  };
  const fill = (select: HTMLSelectElement, devices: Device[], current?: Device) => {
    select.replaceChildren(...devices.map(({ id, name }) => new Option(name, id, false, id === current?.id)));
    select.disabled = !devices.length;
  };

  const microphones = picker("microphone", "麥克風");
  const meter = el("div", "device-meter");
  const bar = el("div");
  meter.append(bar);
  const note = el("div", "dialog-hint");
  dialog.append(meter, note);
  const speakers = picker("speaker", "喇叭或耳機");
  const test = el("button", undefined, "播放測試音");
  test.type = "button";
  test.addEventListener("click", () => audio.tone("test"));
  dialog.append(test);

  const refresh = async () => {
    const devices = await listDevices();
    fill(microphones, devices.microphones, devices.microphone);
    fill(speakers, devices.speakers, devices.speaker);
  };
  const timer = window.setInterval(() => {
    // Hearing works in steps of loudness: this covers the range from -60 dB up.
    const loudness = 1 + Math.log10(Math.max(audio.level, 0.001)) / 3;
    bar.style.width = `${Math.round(Math.min(1, loudness) * 100)}%`;
    note.textContent = audio.trouble.microphone || (audio.muted ? "現在是靜音。" : "說話時，上面的線應該會跟著動。");
  }, 60);
  navigator.mediaDevices.addEventListener("devicechange", refresh);
  // The names are only known once the microphone may be used.
  const opened = running ? Promise.resolve() : audio.openMicrophone().catch(() => {});
  void opened.then(refresh);
}

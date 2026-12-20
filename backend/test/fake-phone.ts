import type { Device, DeviceState, PhoneApi, TaskRequest, TaskStatusInfo, UiNode, UiState } from "../src/mobilerun.ts";

const box = (left: number, top: number, right: number, bottom: number) => ({ left, top, right, bottom });

/** A WhatsApp chat screen as the a11y tree shows it. */
export function chatScreen(opts: { header?: string; composerText?: string; sendDesc?: string; bubbles?: { text: string; status?: string }[]; pkg?: string; extra?: UiNode[] } = {}): UiState {
  const { header = "Kabir", composerText = "", sendDesc = "Send", bubbles = [], pkg = "com.whatsapp", extra = [] } = opts;
  const children: UiNode[] = [
    { text: header, boundsInScreen: box(150, 100, 700, 180) },
    ...bubbles.flatMap((b, i): UiNode[] => {
      const top = 1500 + i * 150;
      return [
        { text: b.text, boundsInScreen: box(400, top, 1000, top + 80) },
        ...(b.status ? [{ contentDescription: b.status, boundsInScreen: box(960, top + 60, 1000, top + 100) }] : []),
      ];
    }),
    { isEditable: true, text: composerText, hint: "Message", boundsInScreen: box(40, 2250, 900, 2350) },
    { contentDescription: sendDesc, isClickable: true, boundsInScreen: box(920, 2250, 1040, 2350) },
    ...extra,
  ];
  return {
    phone_state: { packageName: pkg },
    device_context: { screen_bounds: { width: 1080, height: 2424 } },
    a11y_tree: { className: "FrameLayout", boundsInScreen: box(0, 0, 1080, 2424), children },
  };
}

export class FakePhone implements PhoneApi {
  state: DeviceState = "stopped";
  installed = ["com.whatsapp"];
  /** Screens returned by uiState, in order; the last one repeats. */
  screens: UiState[] = [];
  /** Optional: screen to switch to after a tap. */
  afterTap?: UiState[];
  taps: { x: number; y: number }[] = [];
  deepLinks: string[] = [];
  calls: string[] = [];
  created = 0;

  async getDevice(id: string): Promise<Device> { return { id, name: "fake", state: this.state }; }
  async createDevice(): Promise<Device> { this.created++; this.state = "ready"; return { id: "dev-1", name: "fake", state: "assigned" }; }
  async stop() { this.calls.push("stop"); this.state = "stopped"; }
  async resume() { this.calls.push("resume"); this.state = "ready"; }
  async deleteDevice() { this.calls.push("delete"); this.state = "terminated"; }
  async setIdleTimeout() { this.calls.push("idle"); }
  async packages() { return this.installed; }
  async uiState(): Promise<UiState> { return this.screens.length > 1 ? this.screens.shift()! : this.screens[0]; }
  async openDeepLink(_id: string, link: string) { this.deepLinks.push(link); }
  async tap(_id: string, x: number, y: number) {
    this.taps.push({ x, y });
    if (this.afterTap) this.screens = this.afterTap;
  }
  async globalAction() {}
  async createStreamToken() { return { key: "dr_st_fake", keyId: "k1", expiresAt: "later" }; }

  locations: { latitude: number; longitude: number }[] = [];
  tasks: TaskRequest[] = [];
  cancelled: string[] = [];
  /** Statuses returned by taskStatus, in order; the last one repeats. */
  taskStatuses: TaskStatusInfo[] = [{ status: "completed", succeeded: true, message: "done", output: { summary: "ok", results: [] } }];
  async setLocation(_id: string, latitude: number, longitude: number) { this.locations.push({ latitude, longitude }); }
  async runTask(req: TaskRequest) { this.tasks.push(req); return { id: `task-${this.tasks.length}`, status: "queued" as const }; }
  /** Number of upcoming taskStatus calls that throw, like a network blip. */
  statusErrors = 0;
  async taskStatus(): Promise<TaskStatusInfo> {
    if (this.statusErrors > 0) { this.statusErrors--; throw new TypeError("fetch failed"); }
    return this.taskStatuses.length > 1 ? this.taskStatuses.shift()! : this.taskStatuses[0];
  }
  async cancelTask(id: string) { this.cancelled.push(id); }

  typed: string[] = [];
  started: string[] = [];
  async typeText(_id: string, text: string) { this.typed.push(text); }
  async startApp(_id: string, pkg: string) { this.started.push(pkg); }
}

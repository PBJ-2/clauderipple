import { z } from "zod";
import { appTool, flag, obj, positive, tab, text, url, word } from "./relay-tools.ts";

export const browserNames = (part: string) => [`mcp__Claude_Browser__${part}`, `mcp__remote-devices__Claude_Browser__${part}`];
const browser = browserNames;
const sim = "mcp__Claude_Code_iOS_Simulator__";
const n = z.number().nonnegative();
const xy = z.array(n).length(2);
const action_summary = text.describe("Describe the change and target briefly, without personal data or secrets.");
const mouse = obj({
  ...tab, action: z.enum(["left_click", "right_click", "double_click", "triple_click", "left_click_drag", "scroll", "scroll_to", "hover", "type", "key", "wait", "screenshot", "zoom"]),
  ref: word.optional(), coordinate: xy.optional(), start_coordinate: xy.optional(), region: z.array(n).length(4).optional(),
  modifiers: word.optional(), text: z.string().min(1).optional(), repeat: positive.max(100).optional(),
  scroll_direction: z.enum(["up", "down", "left", "right"]).optional(), scroll_amount: positive.max(10).optional(),
  duration: n.max(10).optional(), scale: n.min(0.1).max(1).optional(), action_summary: action_summary.optional(),
}).refine((a) => {
  if ((a.action.includes("click") || a.action === "type" || a.action === "key") && !a.action_summary) return false;
  if (a.ref && a.coordinate) return false;
  switch (a.action) {
    case "type": case "key": return !!a.text;
    case "wait": return a.duration !== undefined;
    case "zoom": return !!a.region && a.region[2]! > a.region[0]! && a.region[3]! > a.region[1]!;
    case "screenshot": return true;
    case "scroll_to": return !!a.ref;
    case "left_click_drag": return !!a.start_coordinate && !!a.coordinate;
    case "scroll": return !!a.coordinate && !!a.scroll_direction;
    default: return !!a.ref || !!a.coordinate;
  }
});
const device = { device: word.optional(), udid: word.optional() };
const point = { x: n, y: n };
const point2 = { x1: n, y1: n, x2: n, y2: n };
const delay = { dt_ms: z.int().min(0).max(1000).optional() };
const control = obj({
  ...device, action: z.enum(["attach", "launch", "screenshot", "inspect", "tap", "swipe", "touch_path", "touch2_path", "text", "button", "press_key", "set_appearance", "appearance", "set_keyboard", "open_url", "detach", "set_posture", "posture", "rotate"]),
  app_path: word.regex(/^\/.*\.app$/).optional(), bundle_id: word.optional(), x: n.optional(), y: n.optional(), x2: n.optional(), y2: n.optional(),
  points: z.array(obj({ ...point, ...delay })).min(2).max(2000).optional(), points2: z.array(obj({ ...point2, ...delay })).min(2).max(2000).optional(),
  duration: n.optional(), text: z.string().min(1).optional(), name: z.enum(["HOME", "LOCK", "SIRI", "SIDE_BUTTON", "APPLE_PAY", "VOLUME_UP", "VOLUME_DOWN", "MUTE", "BACK", "PLAY_PAUSE"]).optional(),
  key: z.enum(["return", "delete", "forward_delete", "left", "right", "up", "down", "home", "end", "select_all", "undo", "redo", "page_up", "page_down"]).optional(),
  count: positive.max(20).optional(), state: z.enum(["light", "dark", "show", "hide", "closed", "open", "half_open"]).optional(),
  angle: z.int().min(1).max(179).optional(), direction: z.enum(["left", "right"]).optional(), url: word.optional(),
  marker: word.optional(), match_key: z.enum(["label", "value", "role"]).optional(), read_screen: flag,
}).refine((a) => {
  if ((a.device && a.udid) || (a.x === undefined) !== (a.y === undefined) || (a.marker && a.x !== undefined)) return false;
  switch (a.action) {
    case "launch": return !!a.app_path;
    case "tap": return !!a.marker || a.x !== undefined;
    case "swipe": return a.x !== undefined && a.x2 !== undefined && a.y2 !== undefined;
    case "touch_path": case "touch2_path": {
      const points = a.action === "touch_path" ? a.points : a.points2;
      return !!points && points.reduce((t, p) => t + (p.dt_ms ?? 0), 0) <= 30000;
    }
    case "text": return !!a.text;
    case "button": return !!a.name;
    case "press_key": return !!a.key;
    case "set_appearance": return a.state === "light" || a.state === "dark";
    case "set_keyboard": return a.state === "show" || a.state === "hide";
    case "set_posture": return a.state === "open" || a.state === "closed" || (a.state === "half_open" && !!a.angle);
    case "open_url": return !!a.url;
    case "rotate": return !!a.direction;
    default: return true;
  }
});
const visual = { images: true, transient: true };
const privateData = { transient: true };
const direct = [
  appTool("browser_action", browser("computer"), "Use a page ref or coordinates from a fresh screenshot. For clicks, key or type include action_summary. For zoom use region [left,top,right,bottom]. Never enter secrets.", mouse, visual),
  appTool("browser_tree", browser("read_page"), "Read page structure and element refs for interaction.", obj({ ...tab, filter: z.enum(["interactive", "all"]).optional(), depth: positive.optional(), ref_id: word.optional(), max_chars: positive.optional() }), privateData),
  appTool("browser_find", browser("find"), "Find page controls by visible label or role.", obj({ ...tab, query: word }), privateData),
  appTool("browser_fill", browser("form_input"), "Set an identified form control. Never enter secrets.", obj({ ...tab, ref: word, value: z.union([z.string(), z.boolean(), z.number()]), action_summary }), privateData),
  appTool("browser_console", browser("read_console_messages"), "Inspect console output for debugging.", obj({ ...tab, onlyErrors: flag, pattern: word.optional(), limit: positive.optional() }), privateData),
  appTool("browser_network", browser("read_network_requests"), "Inspect requests or one response for debugging; avoid sensitive endpoints.", obj({ ...tab, requestId: word.optional(), urlPattern: word.optional(), limit: positive.optional() }), privateData),
  appTool("browser_inspect_js", browser("javascript_tool"), "Evaluate a page expression for debugging and inspection only, never to modify a site or extract credentials.", obj({ ...tab, text }), { ...privateData, map: (a) => ({ ...a, action: "javascript_exec" }) }),
  appTool("browser_viewport", browser("resize_window"), "Emulate a viewport; restore desktop after testing.", obj({ ...tab, preset: z.enum(["desktop", "tablet", "mobile"]).optional(), width: positive.optional(), height: positive.optional(), colorScheme: z.enum(["light", "dark"]).optional() }).refine((a) => a.width || a.height ? !!a.width && !!a.height && !a.preset : !!a.preset || !!a.colorScheme)),
  appTool("browser_new_tab", browser("tabs_create"), "Create a blank tab and return its id.", obj({ foreground: flag })),
  appTool("browser_select", browser("tabs_select"), "Activate a tab by id.", obj({ tabId: word })),
  appTool("browser_close", browser("tabs_close"), "Close a specified browser tab when requested.", obj({ tabId: word })),
  appTool("browser_access", browser("request_access"), "Ask the person to allow a site only after the browser requests approval. Respect refusals.", obj({ url })),
  appTool("preview_open", browser("preview_start"), "Open an address in a new tab or run a named project preview.", obj({ url: url.optional(), name: word.optional() }).refine((a) => !!a.url !== !!a.name)),
  appTool("preview_servers", browser("preview_list"), "List running project previews.", obj({})),
  appTool("preview_logs", browser("preview_logs"), "Inspect a running preview's logs.", obj({ serverId: word, level: z.enum(["all", "error"]).optional(), lines: positive.optional(), search: word.optional() }), privateData),
  appTool("preview_stop", browser("preview_stop"), "Stop a preview you started by its id.", obj({ serverId: word })),
  appTool("simulator_build", sim + "build", "Build an Xcode scheme for a simulator or get its build_status by build_id.", obj({ ...device, action: z.enum(["build", "build_status"]), project_path: word.optional(), workspace_path: word.optional(), scheme: word.optional(), configuration: word.optional(), build_id: word.optional() }).refine((a) => !(a.device && a.udid) && (a.action === "build_status" ? !!a.build_id : !!a.scheme && !!a.project_path !== !!a.workspace_path)), privateData),
  appTool("simulator", sim + "control", "Control an existing simulator. Attach first for live viewing. Inspect before tapping by coordinates (points), or use an exact marker. Use screenshot for visuals and read_screen for state.", control, visual),
];

// A batch can contain only operations already available on the same host. Translate each through
// its normal planner rather than giving the model access to a raw tool name or a nested batch.
const batchable = direct.filter((tool) => tool.name.startsWith("browser_") && tool.name !== "browser_access");
const batch = appTool("browser_sequence", browser("browser_batch"), "Run ordered browser steps on one host. Use browser_action, browser_tree, browser_find, browser_fill etc. for step names and their usual inputs. Stops at the first error.", obj({ actions: z.array(obj({ name: z.enum(batchable.map((t) => t.name)), input: z.record(z.string(), z.unknown()) })).min(1).max(20) }), visual);
export const screenTools = [...direct, {
  ...batch,
  plan(args, offers) {
    const outer = batch.plan(args, offers);
    if ("error" in outer) return outer;
    const prefix = outer.real.slice(0, -"browser_batch".length);
    const actions = [];
    for (const item of outer.input.actions as { name: string; input: Record<string, unknown> }[]) {
      const step = batchable.find((tool) => tool.name === item.name)!;
      const result = step.plan(item.input, (real) => real.startsWith(prefix) && offers(real));
      if ("error" in result) return { error: result.error || "A step isn't available on this browser." };
      actions.push({ name: result.real.slice(prefix.length), input: result.input });
    }
    return { real: outer.real, input: { actions } };
  },
} satisfies import("./relay.ts").RelayTool];

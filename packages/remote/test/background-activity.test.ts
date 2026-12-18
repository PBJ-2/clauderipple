import test from "node:test";
import assert from "node:assert/strict";
import { BackgroundActivity } from "../src/background-activity.ts";
import { BackgroundTasks } from "../src/desktop.ts";
import { activityOverview } from "../web/activity.ts";
import type { TimelineItem } from "../web/timeline.ts";

const launch = (activity: BackgroundActivity, id: string, tool: string, input: Record<string, unknown>, result: Record<string, unknown>, ok = true) => {
  activity.call(id, tool, input); activity.result(id, ok, JSON.stringify(result), 10);
};

test("a worker's effort is shown only when its record gives one", () => {
  const activity = new BackgroundActivity();
  activity.accept({ kind: "subagent", toolUseId: "w1", sub: "sub-w1", description: "Review", model: "claude-haiku-5-5", effort: "high", status: "running", steps: 0 }, text => String(text));
  activity.accept({ kind: "subagent", toolUseId: "w2", sub: "sub-w2", description: "Plain", model: "claude-haiku-5-5", status: "running", steps: 0 }, text => String(text));
  assert.deepEqual(activity.active.map(task => [task.sub, task.model, task.effort ?? null]), [
    ["sub-w1", "claude-haiku-5-5", "high"],
    ["sub-w2", "claude-haiku-5-5", null],
  ]);
  // A later update without an effort keeps the one already recorded.
  activity.accept({ kind: "subagent", toolUseId: "w1", sub: "sub-w1", description: "Review", model: "claude-haiku-5-5", status: "done", steps: 2 }, text => String(text));
  assert.equal([...activity.active, ...activity.history].find(task => task.sub === "sub-w1")?.effort, "high");
});

test("background commands, Monitor, CronCreate/List/Delete and dynamic wakeups retain exact observed lifecycle", () => {
  const activity = new BackgroundActivity();
  launch(activity, "bash", "Bash", { command: "npm test\nsecond command" }, { backgroundTaskId: "shell" });
  launch(activity, "monitor", "Monitor", { description: "PR CI watch", command: "gh pr checks 1 --watch" }, { taskId: "watch", timeoutMs: 300000 });
  launch(activity, "cron", "CronCreate", { cron: "*/5 * * * *", prompt: "Check CI\nDo not merge" }, { id: "cron-1", recurring: true });
  launch(activity, "wakeup", "ScheduleWakeup", { reason: "Wait for CI", prompt: "Resume check" }, { scheduledFor: 1000 });
  assert.deepEqual(activity.active.map(task => task.kind), ["shell", "monitor", "schedule", "schedule"]);
  assert.equal(activity.active[0]?.command, "npm test\nsecond command");
  launch(activity, "failed-stop", "TaskStop", { task_id: "watch" }, {}, false);
  assert.equal(activity.active.length, 4);
  launch(activity, "stop", "TaskStop", { task_id: "watch" }, {});
  activity.notice("<task-notification><task-id>shell</task-id><status>failed</status></task-notification>", 20);
  launch(activity, "delete", "CronDelete", { id: "cron-1" }, { id: "cron-1" });
  launch(activity, "cancel-wakeup", "ScheduleWakeup", { stop: true }, { stopped: true, cancelledWakeups: 1 });
  assert.equal(activity.active.length, 0);
  assert.deepEqual(activity.history.map(task => task.state), ["stopped", "stopped", "stopped", "failed"]);
  launch(activity, "list", "CronList", {}, { jobs: [{ id: "listed", cron: "0 * * * *", prompt: "Exact pending prompt" }] });
  assert.equal(activity.active[0]?.id, "listed");
  launch(activity, "empty-list", "CronList", {}, { jobs: [] });
  assert.equal(activity.active.length, 0);
});

test("authoritative hook inventory exposes unfamiliar PR/CI work without inventing status or dropping absent work", () => {
  const activity = new BackgroundActivity();
  launch(activity, "shell", "Bash", { command: "sleep 1" }, { backgroundTaskId: "shell" });
  activity.inventory({ background_tasks: [{ id: "pr-ci", type: "pr_ci_subscription", status: "pending", description: "PR #9 CI subscription" }], session_crons: [{ id: "cron", schedule: "0 9 * * *", recurring: true, prompt: "Check PR" }] }, 30);
  assert.equal(activity.known, true);
  assert.equal(activity.active.find(task => task.id === "pr-ci")?.category, "pr_ci_subscription");
  assert.equal(activity.active.some(task => task.id === "shell"), false, "unconfirmed work must not block the live query");
  assert.equal(activity.history.find(task => task.id === "shell")?.state, "unknown", "absence is not proof of success or failure");
  activity.accept({ kind: "notice", code: "host_restarted" }, text => String(text));
  assert.equal(activity.known, false);
  assert.equal(activity.active.length, 0);
  assert.equal(activity.history.length, 3);
  assert.ok(activity.history.every(task => task.state === "unknown"));
});

test("desktop records preserve Monitor and cron work after the main answer ends", () => {
  const tasks = new BackgroundTasks();
  const accept = (value: unknown) => tasks.accept(JSON.stringify(value));
  accept({ type: "assistant", message: { content: [{ type: "tool_use", id: "monitor", name: "Monitor", input: { command: "gh pr checks --watch", description: "CI" } }] } });
  accept({ type: "user", toolUseResult: { taskId: "m" }, message: { content: [{ type: "tool_result", tool_use_id: "monitor", content: "started" }] } });
  accept({ type: "assistant", message: { stop_reason: "end_turn", content: [{ type: "text", text: "Waiting" }] } });
  assert.equal(tasks.list[0]?.kind, "monitor");
  accept({ type: "user", message: { content: "<task-notification><task-id>m</task-id><status>completed</status></task-notification>" } });
  assert.equal(tasks.count, 0);
  assert.equal(tasks.history[0]?.state, "done");
});

test("a Monitor that ran out its time is over: its expiry notice carries no <status>, and the monitor does not stay running for hours", () => {
  // The Claude app's own words (ccdfa6cd, 2026-12-11): a Monitor started 11:14 read "running" on the phone at 17:41
  // although its expiry notice had arrived 30 minutes after its start.
  const tasks = new BackgroundTasks();
  const accept = (value: unknown) => tasks.accept(JSON.stringify(value));
  accept({ type: "assistant", timestamp: "2026-12-11T02:14:50.000Z", message: { content: [{ type: "tool_use", id: "monitor", name: "Monitor", input: { command: "tail -n 0 -F router.log | grep x", description: "log watch" } }] } });
  accept({ type: "user", timestamp: "2026-12-11T02:14:51.513Z", toolUseResult: { taskId: "bk4qhtqax" }, message: { content: [{ type: "tool_result", tool_use_id: "monitor", content: "Monitor started (task bk4qhtqax, expires in 30m unless the source ends first)" }] } });
  accept({ type: "assistant", timestamp: "2026-12-11T02:15:00.000Z", message: { stop_reason: "end_turn", content: [{ type: "text", text: "Watching" }] } });
  assert.deepEqual(tasks.list.map(task => [task.id, task.kind]), [["bk4qhtqax", "monitor"]]);
  // An event the monitor delivered is not its end.
  accept({ type: "attachment", timestamp: "2026-12-11T02:20:00.000Z", attachment: { type: "queued_command", prompt: "<task-notification>\n<task-id>bk4qhtqax</task-id>\n<summary>Monitor event: \"log watch\"</summary>\n<event>AGY agy-x -> 200</event>\n</task-notification>" } });
  assert.equal(tasks.count, 1);
  // The queued notice (an attachment while a turn runs) and the user line both end it.
  accept({ type: "attachment", timestamp: "2026-12-11T02:44:51.513Z", attachment: { type: "queued_command", prompt: "<task-notification>\n<task-id>bk4qhtqax</task-id>\n<summary>Monitor event: \"log watch\"</summary>\n<event>[Monitor expired after 30m with no events delivered. Re-arm it if you still need the watch — and widen the filter if silence was unexpected.]</event>\n</task-notification>" } });
  assert.equal(tasks.count, 0);
  assert.deepEqual(tasks.history.map(task => [task.id, task.state, task.endedAt]), [["bk4qhtqax", "done", Date.parse("2026-12-11T02:44:51.513Z")]]);
  const again = new BackgroundActivity();
  launch(again, "m", "Monitor", { description: "Watch", command: "tail -f x" }, { taskId: "w" });
  again.notice("<task-notification><task-id>w</task-id><summary>Monitor event: \"Watch\"</summary><event>[Monitor expired after 3m 55s with 2 events delivered. Re-arm it if you still need the watch.]</event></task-notification>", 40);
  assert.equal(again.active.length, 0);
  assert.equal(again.history[0]?.state, "done");
});

test("a worker whose notification says completed is not running, however many background commands it once started", () => {
  const tasks = new BackgroundTasks();
  const accept = (value: unknown) => tasks.accept(JSON.stringify(value));
  accept({ type: "assistant", timestamp: "2026-12-11T03:09:57.000Z", message: { content: [{ type: "tool_use", id: "agent", name: "Agent", input: { description: "Fix", prompt: "p" } }] } });
  accept({ type: "user", timestamp: "2026-12-11T03:09:57.690Z", toolUseResult: { isAsync: true, status: "async_launched", agentId: "ace" }, message: { content: [{ type: "tool_result", tool_use_id: "agent", content: "Async agent launched successfully.\nagentId: ace" }] } });
  // The worker's own `until ! pgrep …` wait is a line of its transcript, not of the session's: it counts for nothing here.
  accept({ type: "assistant", isSidechain: true, timestamp: "2026-12-11T03:11:00.000Z", message: { content: [{ type: "tool_use", id: "wait", name: "Bash", input: { command: "until ! pgrep -f x; do sleep 5; done", run_in_background: true } }] } });
  accept({ type: "user", isSidechain: true, timestamp: "2026-12-11T03:11:01.000Z", toolUseResult: { backgroundTaskId: "bwait" }, message: { content: [{ type: "tool_result", tool_use_id: "wait", content: "started" }] } });
  assert.deepEqual(tasks.list.map(task => task.id), ["ace"]);
  accept({ type: "user", timestamp: "2026-12-11T03:16:01.967Z", message: { content: "<task-notification>\n<task-id>ace</task-id>\n<status>completed</status>\n<summary>Agent \"Fix\" is waiting on its own background work</summary>\n</task-notification>" } });
  assert.equal(tasks.count, 0);
  assert.equal(tasks.history[0]?.state, "done");
});

test("worker overview deduplicates aliases, preserves running lists and separates failed, done and stopped workers", () => {
  const items: TimelineItem[] = ["running", "done", "failed", "stopped"].map((state, index) => ({ type: "subagent", key: `s${index}`, ver: "1", toolUseId: `w${index}`, sub: `sub-${index}`, description: state, model: null, status: state as "running" | "done" | "failed" | "stopped", steps: 0 }));
  const view = activityOverview(items, [{ id: "engine-id", sub: "sub-0", kind: "agent", label: "running", startedAt: 1 }], [{ id: "duplicate", sub: "sub-2", kind: "agent", label: "failed", state: "failed", startedAt: 1 }]);
  assert.deepEqual(view.counts, { running: 1, unknown: 0, done: 1, failed: 1, stopped: 1 });
  assert.equal(view.active[0]?.id, "engine-id");
  assert.equal(view.recent.length, 3);
});

test("a worker's model reaches the task list and survives an event that does not name it", () => {
  const activity = new BackgroundActivity();
  const worker = (model: string | null, status: "running" | "done") => activity.accept({ kind: "subagent", toolUseId: "w", sub: "sub-w", description: "Review", model, status, steps: 0 }, text => String(text));
  worker("gpt-6.1-sol", "running");
  assert.equal(activity.active[0]?.model, "gpt-6.1-sol");
  worker(null, "done");
  assert.equal(activity.history[0]?.model, "gpt-6.1-sol");
  const items: TimelineItem[] = [{ type: "subagent", key: "s", ver: "1", toolUseId: "w", sub: "sub-w", description: "Review", model: null, status: "running", steps: 0 }];
  assert.equal(activityOverview(items, [{ id: "w", sub: "sub-w", kind: "agent", label: "Review", startedAt: 1, model: "gpt-6.1-sol" }]).active[0]?.model, "gpt-6.1-sol", "a timeline card without a model keeps the host's");
  items[0] = { ...items[0]!, model: "gemini-3.8-flash" } as TimelineItem;
  assert.equal(activityOverview(items).active[0]?.model, "gemini-3.8-flash");
});

test("a TaskStop answered 'No task found' ends the task as unknown; other failed stops leave it running (#176)", () => {
  const activity = new BackgroundActivity();
  launch(activity, "m", "Monitor", { description: "Watch", command: "tail -f x" }, { taskId: "gone" });
  launch(activity, "s", "Bash", { command: "sleep 1", run_in_background: true }, { backgroundTaskId: "other" });
  activity.call("stop-other", "TaskStop", { task_id: "other" });
  activity.result("stop-other", false, "<tool_use_error>Permission denied</tool_use_error>", 15);
  assert.deepEqual(activity.active.map(task => task.id), ["gone", "other"]);
  // The text Claude Code writes into the transcript (verified in real session records, 2026-10).
  activity.call("stop-gone", "TaskStop", { task_id: "gone" });
  activity.result("stop-gone", false, "<tool_use_error>No task found with ID: gone</tool_use_error>", 20);
  assert.deepEqual(activity.active.map(task => task.id), ["other"]);
  assert.deepEqual(activity.history.map(task => [task.id, task.state, task.endedAt]), [["gone", "unknown", 20]]);
});

test("a 'No task found' stop leaves a task that already ended with the state and time it ended with (#176)", () => {
  const activity = new BackgroundActivity();
  launch(activity, "m", "Monitor", { description: "Watch", command: "tail -f x" }, { taskId: "finished" });
  launch(activity, "s", "Bash", { command: "sleep 1", run_in_background: true }, { backgroundTaskId: "stopped" });
  activity.notice("<task-notification><task-id>finished</task-id><status>completed</status></task-notification>", 30);
  activity.call("stop-s", "TaskStop", { task_id: "stopped" });
  activity.result("stop-s", true, "{}", 40);
  assert.deepEqual(activity.history.map(task => [task.id, task.state, task.endedAt]).sort(), [["finished", "done", 30], ["stopped", "stopped", 40]]);
  for (const [call, task] of [["a", "finished"], ["b", "stopped"]] as const) {
    activity.call(call, "TaskStop", { task_id: task });
    activity.result(call, false, `<tool_use_error>No task found with ID: ${task}</tool_use_error>`, 99);
  }
  assert.deepEqual(activity.history.map(task => [task.id, task.state, task.endedAt]).sort(), [["finished", "done", 30], ["stopped", "stopped", 40]], "neither state nor end time is overwritten");
});

test("tasks the host moved to history as unknown render under Recent, not among the running work (#176)", () => {
  const lost = { id: "gone", kind: "monitor" as const, label: "Old watch", startedAt: 1, state: "unknown" as const };
  const live = { id: "live", kind: "shell" as const, label: "Running", startedAt: 5, state: "running" as const };
  const view = activityOverview([], [live], [lost, { id: "ok", kind: "shell", label: "Done", startedAt: 2, state: "done", endedAt: 3 }]);
  assert.deepEqual(view.active.map(task => task.id), ["live"]);
  assert.deepEqual(view.recent.map(task => task.id).sort(), ["gone", "ok"]);
  assert.equal(view.counts.unknown, 1, "the summary still counts it");
  // An older host that still lists the task as active keeps it with the running work.
  const older = activityOverview([], [{ ...lost }], [lost]);
  assert.deepEqual(older.active.map(task => task.id), ["gone"]);
  assert.deepEqual(older.recent, []);
  // Tasks with no state and `running` tasks are unchanged.
  assert.deepEqual(activityOverview([], [{ id: "x", kind: "agent", label: "x", startedAt: null }]).active.map(task => task.id), ["x"]);
});

test("a shell's output that quotes a worker's launch words launched nothing", () => {
  const activity = new BackgroundActivity();
  activity.call("sed", "Bash", { command: "sed -n 1,20p desktop.test.ts", description: "Read the tests" });
  activity.result("sed", true, 'content: "Async agent launched"\n  agentId: worker }', 10, { stdout: "…", interrupted: false });
  assert.equal(activity.active.length, 0);
  activity.call("agent", "Agent", { description: "Review", run_in_background: true });
  activity.result("agent", true, "Async agent launched successfully\nagentId: real-worker", 10, {});
  assert.deepEqual(activity.active.map(task => [task.id, task.kind]), [["real-worker", "agent"]]);
});

test("a SendMessage that resumes an ended worker runs it again until its next notification; one to a running worker changes nothing", () => {
  const activity = new BackgroundActivity();
  launch(activity, "agent", "Agent", { description: "Review", run_in_background: true }, { isAsync: true, agentId: "ace" });
  activity.notice("<task-notification><task-id>ace</task-id><status>completed</status></task-notification>", 20);
  assert.deepEqual(activity.history.map(task => [task.id, task.state, task.endedAt]), [["ace", "done", 20]]);
  // A message to a worker still running names no resumed id.
  launch(activity, "early", "SendMessage", { to: "ace" }, { success: true, message: "Message queued" });
  assert.equal(activity.active.length, 0);
  // The resume result comes as the record's structured result, or as the text an SDK event carries.
  activity.call("send", "SendMessage", { to: "ace", message: "go on" });
  activity.result("send", true, "{}", 30, { success: true, message: "Resuming agent ace", resumedAgentId: "ace", revivedAgentId: "ace" });
  assert.deepEqual(activity.active.map(task => [task.id, task.sub, task.state, task.startedAt, task.endedAt ?? null]), [["ace", "sub-agent", "running", 30, null]]);
  assert.equal(activity.history.length, 0);
  // A repeated message to it, now running, keeps its start.
  launch(activity, "again", "SendMessage", { to: "ace" }, { success: true, resumedAgentId: "ace" });
  assert.equal(activity.active[0]?.startedAt, 30, "a message to a worker already running again restarts nothing");
  activity.notice("<task-notification><task-id>ace</task-id><status>failed</status></task-notification>", 50);
  assert.deepEqual(activity.history.map(task => [task.id, task.state, task.endedAt]), [["ace", "failed", 50]]);
  // Resumed once more from the text form alone.
  activity.call("third", "SendMessage", { to: "ace" });
  activity.result("third", true, JSON.stringify({ success: true, resumedAgentId: "ace" }), 60);
  assert.deepEqual(activity.active.map(task => [task.state, task.startedAt]), [["running", 60]]);
  // The SDK event path: the worker's subagent events agree, and an event after the resume keeps its start.
  const sdk = new BackgroundActivity();
  const accept = (event: Parameters<BackgroundActivity["accept"]>[0]) => sdk.accept(event, text => String(text));
  accept({ kind: "subagent", toolUseId: "w", sub: "sub-w", description: "Review", model: null, status: "done", steps: 1, at: 5 });
  accept({ kind: "subagent", toolUseId: "w", sub: "sub-w", description: "Review", model: null, status: "running", steps: 1, at: 9 });
  assert.deepEqual(sdk.active.map(task => [task.id, task.startedAt]), [["w", 9]]);
  accept({ kind: "subagent", toolUseId: "w", sub: "sub-w", description: "Review", model: null, status: "running", steps: 2, at: 12 });
  assert.equal(sdk.active[0]?.startedAt, 9);
});

test("the overview lists a resumed worker as running; a transcript replay from scratch reaches the same state", () => {
  const records: unknown[] = [
    { type: "assistant", timestamp: "2026-12-01T01:00:01Z", message: { content: [{ type: "tool_use", id: "toolu_a", name: "Agent", input: { description: "Review", run_in_background: true } }] } },
    { type: "user", timestamp: "2026-12-01T01:00:02Z", toolUseResult: { isAsync: true, agentId: "ace" }, message: { content: [{ type: "tool_result", tool_use_id: "toolu_a", content: "launched" }] } },
    { type: "user", timestamp: "2026-12-01T01:00:10Z", message: { content: "<task-notification><task-id>ace</task-id><tool-use-id>toolu_a</tool-use-id><status>completed</status></task-notification>" } },
    { type: "assistant", timestamp: "2026-12-01T01:00:20Z", message: { content: [{ type: "tool_use", id: "send", name: "SendMessage", input: { to: "ace" } }] } },
    { type: "user", timestamp: "2026-12-01T01:00:21Z", toolUseResult: { success: true, resumedAgentId: "ace" }, message: { content: [{ type: "tool_result", tool_use_id: "send", content: "{}" }] } },
  ];
  const replay = (upTo: number) => { const tasks = new BackgroundTasks(); for (const record of records.slice(0, upTo)) tasks.accept(JSON.stringify(record)); return tasks; };
  const ended = replay(3), resumed = replay(5);
  assert.deepEqual([ended.count, ended.history[0]?.state], [0, "done"]);
  assert.deepEqual([resumed.count, resumed.list[0]?.startedAt, resumed.history.length], [1, Date.parse("2026-12-01T01:00:21Z"), 0]);
  const items: TimelineItem[] = [{ type: "subagent", key: "s", ver: "1", toolUseId: "toolu_a", sub: "sub-toolu_a", description: "Review", model: null, status: "running", steps: 0 }];
  const view = activityOverview(items, resumed.list, resumed.history);
  assert.deepEqual(view.active.map(task => [task.sub, task.state]), [["sub-toolu_a", "running"]]);
  assert.deepEqual(view.counts, { running: 1, unknown: 0, done: 0, failed: 0, stopped: 0 });
  // Before the host list catches up, the timeline row alone still reads running.
  assert.equal(activityOverview(items).counts.running, 1);
});

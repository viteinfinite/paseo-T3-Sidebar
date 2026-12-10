import * as React from "react";
import { ActivityIndicator, Modal, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import {
  useAgent, useAgents, useComposers, useHosts, usePaseo, useProject, useProjects, useWorkspace, useWorkspaces,
  type AgentRef, type PluginClientContext, type PluginSidebarViewProps, type ProjectRef, type WorkspaceRef,
} from "@getpaseo/plugin/client";
import type { PluginAgentSnapshot, PluginWorkspaceSnapshot } from "@getpaseo/plugin";
import { Icon, copyText } from "@getpaseo/plugin/client/ui";
import {
  closeSidebar, dockNavigation, elementTop, navigateHistory, onCardPointer, openAddProject, openNewChat, viewportSize,
} from "./client/web";
import { projectBadgeColors } from "./client/project-color";
import { pinFilled } from "./client/pin-icon";
import { paseoLogo } from "./client/paseo-logo";
import { providerIcons } from "./client/provider-icons";

const settledKey = "thread-inbox.settled";
/** ISO time the chat was settled; orders the Settled list. */
const settledAtKey = "thread-inbox.settledAt";
const snoozedUntilKey = "thread-inbox.snoozedUntil";
type Props = PluginSidebarViewProps;
type Colors = Props["theme"]["colors"];
type Shelf = "inbox" | "working" | "settled" | "snoozed";

function snoozeChoices() {
  const now = new Date();
  const clock = (value: Date) => value.getHours() + ":" + String(value.getMinutes()).padStart(2, "0");
  const next = (dayOffset: number, hours: number) => {
    const value = new Date(now);
    value.setDate(value.getDate() + dayOffset);
    value.setHours(hours, 0, 0, 0);
    return value;
  };
  const weekdays = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const nextMonday = new Date(now);
  nextMonday.setDate(nextMonday.getDate() + (((8 - nextMonday.getDay()) % 7) || 7));
  nextMonday.setHours(9, 0, 0, 0);
  const evening = next(0, 18);
  const choices = [
    { label: "In 1 hour (" + clock(new Date(now.getTime() + 3600e3)) + ")", until: new Date(now.getTime() + 3600e3).toISOString() },
    { label: "In 3 hours (" + clock(new Date(now.getTime() + 3 * 3600e3)) + ")", until: new Date(now.getTime() + 3 * 3600e3).toISOString() },
  ];
  if (evening > now) choices.push({ label: "This evening (" + clock(evening) + ")", until: evening.toISOString() });
  choices.push({ label: "Tomorrow (" + clock(next(1, 9)) + ")", until: next(1, 9).toISOString() });
  choices.push({ label: "Next week (" + weekdays[nextMonday.getDay()] + " " + clock(nextMonday) + ")", until: nextMonday.toISOString() });
  return choices;
}

function parseSnoozeDuration(input: string): number | null {
  const match = /^(\d+(?:[.,]\d+)?)(m|min|h|hr|d)?$/.exec(input.trim().toLowerCase());
  if (!match) return null;
  const amount = Number(match[1].replace(",", "."));
  if (!Number.isFinite(amount) || amount <= 0) return null;
  const factor = match[2] === "m" || match[2] === "min" ? 60e3 : match[2] === "d" ? 86400e3 : 3600e3;
  return Math.round(amount * factor);
}
type Change = (reference: AgentRef, settled: boolean, title: string) => void;
/** Clears settled and snoozed state so a chat returns to the inbox. */
type Revive = (reference: AgentRef) => Promise<void>;

/** Short span such as "now", "5m", "3h" or "2d"; empty for an invalid value. */
function formatSpan(milliseconds: number, round: (value: number) => number): string {
  if (!Number.isFinite(milliseconds)) return "";
  if (milliseconds < 60e3) return "now";
  const minutes = round(milliseconds / 60e3);
  if (minutes < 60) return minutes + "m";
  if (minutes < 1440) return round(minutes / 60) + "h";
  return round(minutes / 1440) + "d";
}

/** Time since an ISO timestamp, rounded down. */
const formatAge = (since: string) => formatSpan(Date.now() - Date.parse(since), Math.floor);

/** Time until an ISO timestamp, rounded up. */
const formatRemaining = (until: string) => formatSpan(Date.parse(until) - Date.now(), Math.ceil);

/** The status rules shared by thread cards, subagent cells and shelf grouping. */
function agentPhase(agent: Pick<PluginAgentSnapshot, "status" | "attentionReason">) {
  const failed = agent.status === "error" || agent.attentionReason === "error";
  return {
    failed,
    working: !failed && (agent.status === "running" || agent.status === "initializing"),
    done: agent.status === "idle" && agent.attentionReason === "finished",
  };
}

const providerBrand = (provider: string) => providerIcons[provider === "claude-code" ? "claude" : provider];

const errorText = (cause: unknown) => cause instanceof Error ? cause.message : String(cause);

/** Right-hand status of a thread or subagent: failed, working timer, done, attention dot, or age. */
function StatusIndicator({ failed, working, done, attention, age, workingSince, colors }: {
  failed: boolean; working: boolean; done: boolean; attention: boolean; age: string;
  workingSince: string | null; colors: Colors;
}) {
  if (failed) return <Icon name="CircleX" size={14} color={colors.statusDanger} />;
  if (working) return <WorkingTime since={workingSince} />;
  if (done) return <View style={s.status}>
    <Icon name="CircleCheck" size={14} color={colors.statusSuccess} />
    <Text style={[s.statusLabel, { color: colors.statusSuccess }]}>Done</Text>
  </View>;
  if (attention) return <Icon name="CircleDot" size={12} color={colors.accent} />;
  return <Text style={[s.small, { color: colors.foregroundMuted }]}>{age}</Text>;
}

const hoveredThread = { key: null as string | null, listeners: new Set<(key: string | null) => void>() };

function setHoveredThread(key: string | null) {
  if (hoveredThread.key === key) return;
  hoveredThread.key = key;
  for (const listener of hoveredThread.listeners) listener(key);
}

/** One interval per period shared by every subscriber, instead of one timer per row. */
const clocks = new Map<number, { timer: ReturnType<typeof setInterval>; listeners: Set<() => void> }>();

function subscribeClock(period: number, listener: () => void) {
  let clock = clocks.get(period);
  if (!clock) {
    const listeners = new Set<() => void>();
    clock = { listeners, timer: setInterval(() => { for (const notify of listeners) notify(); }, period) };
    clocks.set(period, clock);
  }
  clock.listeners.add(listener);
  return () => {
    clock.listeners.delete(listener);
    if (clock.listeners.size === 0) { clearInterval(clock.timer); clocks.delete(period); }
  };
}

/** The current time, refreshed every `period` ms; pass null to stop ticking. */
function useNow(period: number | null) {
  const [now, setNow] = React.useState(Date.now);
  React.useEffect(() => period == null ? undefined : subscribeClock(period, () => setNow(Date.now())), [period]);
  return now;
}

function WorkingTime({ since }: { since: string | null }) {
  const [mounted] = React.useState(Date.now);
  const now = useNow(1000);
  const start = Date.parse(since ?? "");
  const seconds = Math.max(0, Math.floor((now - (Number.isFinite(start) ? start : mounted)) / 1000));
  const duration = seconds < 60 ? seconds + "s" : Math.floor(seconds / 60) + "m " + seconds % 60 + "s";
  return <View style={s.status}>
    <ActivityIndicator size={13} color="#469fff" />
    <Text style={[s.statusLabel, { color: "#469fff", fontVariant: ["tabular-nums"] }]}>Working {duration}</Text>
  </View>;
}

function MenuRow({ label, colors, icon, danger, muted, chevron, disabled, highlight, onPress, onHoverIn }: {
  label: string; colors: Colors; icon?: string; danger?: boolean; muted?: boolean; chevron?: boolean;
  disabled?: boolean; highlight?: boolean; onPress: (top: number) => void; onHoverIn?: (top: number) => void;
}) {
  const [hover, setHover] = React.useState(false);
  const rowRef = React.useRef<any>(null);
  const rowTop = () => elementTop(rowRef.current);
  return <View ref={rowRef}>
    <Pressable accessibilityRole="button" accessibilityLabel={label} disabled={disabled}
      onPress={() => onPress(rowTop())}
      onHoverIn={() => { setHover(true); onHoverIn?.(rowTop()); }} onHoverOut={() => setHover(false)}
      style={[s.menuItem, (hover || highlight === true) && { backgroundColor: colors.surface2 }]}>
      {icon ? <Icon name={icon} size={14} color={danger ? colors.statusDanger : colors.foregroundMuted} /> : null}
      <Text numberOfLines={1} style={{ flex: 1, fontSize: 13,
        color: danger ? colors.statusDanger : muted ? colors.foregroundMuted : colors.foreground }}>{label}</Text>
      {chevron ? <Icon name="ChevronRight" size={14} color={colors.foregroundMuted} /> : null}
    </Pressable>
  </View>;
}

function MenuDivider({ colors }: { colors: Colors }) {
  return <View style={[s.menuDivider, { backgroundColor: colors.border }]} />;
}

/** A count chip on a thread card that folds the subagent list open; takes the project badge tint on hover. */
function FoldChip({ icon, count, label, open, toggle, colors, tint, chevron = false }: {
  icon: string; count: number; label: string; open: boolean; toggle: () => void; colors: Colors;
  tint: { background: string; foreground: string }; chevron?: boolean;
}) {
  const [hover, setHover] = React.useState(false);
  const muted = hover ? tint.foreground : colors.foregroundMuted;
  return <Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ expanded: open }}
    onPress={toggle} onHoverIn={() => setHover(true)} onHoverOut={() => setHover(false)}
    style={[s.chip, { backgroundColor: hover ? tint.background : colors.surface2 }]}>
    <Icon name={icon} size={10} color={muted} />
    <Text style={{ fontSize: 10, fontWeight: "600", color: hover ? tint.foreground : colors.foreground }}>{count}</Text>
    {chevron && <Icon name={open ? "ChevronUp" : "ChevronDown"} size={10} color={muted} />}
  </Pressable>;
}

function SubagentRow({ reference, view }: { reference: AgentRef; view: Props }) {
  const agent = useAgent(reference);
  if (!agent) return null;
  return <SubagentCell reference={reference} workspace={agent.workspace} view={view}
    title={agent.title || "Subagent"} provider={agent.provider} activity={agent.lastActivityAt}
    {...agentPhase(agent)} attention={agent.requiresAttention} />;
}

/** A compact, indented cell for one child agent in the unfolded subagent list. */
function SubagentCell({ reference, workspace, view, title, provider, activity, working, failed, done, attention }: {
  reference: AgentRef; workspace: WorkspaceRef; view: Props; title: string; provider: string; activity: string;
  working: boolean; failed: boolean; done: boolean; attention: boolean;
}) {
  const { colors } = view.theme;
  const item = useWorkspace(workspace);
  const [hover, setHover] = React.useState(false);
  const selected = view.active.agent?.key === reference.key;
  const brand = providerBrand(provider);
  const age = formatAge(activity);
  const status = failed ? "Failed" : working ? "Working" : done ? "Done" : attention ? "Needs attention" : age;
  return <Pressable accessibilityRole="button" accessibilityLabel={[title, provider, status].join(", ")}
    accessibilityState={{ selected }} onPress={() => view.navigation.openAgent(reference)}
    onHoverIn={() => setHover(true)} onHoverOut={() => setHover(false)}
    style={[s.subagentRow, { backgroundColor: selected || hover ? colors.surface2 : "transparent" }]}>
    <Text numberOfLines={1} style={[s.subagentTitle, s.grow,
      { color: colors.foreground, fontWeight: selected || done ? "600" : "400" }]}>{title}</Text>
    <View accessibilityRole="image" accessibilityLabel={provider}>
      <Icon icon={brand ?? "Bot"} size={13} color={colors.foregroundMuted} />
    </View>
    <StatusIndicator failed={failed} working={working} done={done} attention={attention} age={age}
      workingSince={item?.status === "running" ? item.statusEnteredAt : null} colors={colors} />
  </Pressable>;
}

/**
 * Brings a settled or snoozed chat back to the inbox when the user starts a new draft in it. Only the
 * empty-to-non-empty transition counts, so a draft that was already there when the chat was settled
 * does not undo the settle.
 */
function DraftReviver({ reference, revive }: { reference: AgentRef; revive: Revive }) {
  const composers = useComposers({ agentId: reference.id });
  const hasDraft = (composers.find(entry => entry.context === "agent")?.prompt.trim() ?? "") !== "";
  const hadDraft = React.useRef<boolean | null>(null);
  React.useEffect(() => {
    const before = hadDraft.current;
    hadDraft.current = hasDraft;
    if (before === false && hasDraft) void revive(reference);
  }, [hasDraft, reference, revive]);
  return null;
}

const ThreadRow = React.memo(function ThreadRow({ reference, shelf, pending, change, revive, notify, view }: {
  reference: AgentRef; shelf: Shelf; pending: boolean; change: Change; revive: Revive;
  notify: (message: string) => void; view: Props;
}) {
  const agent = useAgent(reference);
  if (!agent) return null;
  const { failed, done } = agentPhase(agent);
  const snoozeStored = agent.metadata?.[snoozedUntilKey];
  return <ThreadCard reference={reference} workspace={agent.workspace} shelf={shelf} pending={pending}
    change={change} revive={revive} notify={notify} view={view} title={agent.title || "Untitled thread"} provider={agent.provider}
    activity={agent.lastActivityAt} failed={failed} done={done} attention={agent.requiresAttention && !done}
    snoozedUntil={typeof snoozeStored === "string" ? snoozeStored : null}
    backgroundCount={agent.backgroundWork?.count ?? 0} />;
});

/** Menu panel width; must match s.menuPanel. */
const menuWidth = 216;
/** A flyout sheet opens this far to the side of the main menu: one panel width plus a gap. */
const flyoutOffset = menuWidth + 6;
const viewportMargin = 8;
/** Tallest the main menu and a sheet get, used to keep them on screen. */
const menuMaxHeight = 340;
const sheetMaxHeight = 300;

/**
 * The chat context menu. Mounted only while open, so its sheets are not built for every row. On wide web
 * layouts sheets fly out beside the menu; elsewhere they replace it.
 */
function ThreadMenu({ reference, workspace, item, title, settled, snoozed, pending, change, anchor, compact, colors, onClose }: {
  reference: AgentRef; workspace: WorkspaceRef; item: PluginWorkspaceSnapshot; title: string;
  settled: boolean; snoozed: boolean; pending: boolean; change: Change; anchor: { x: number; y: number };
  compact: boolean; colors: Colors; onClose: () => void;
}) {
  const paseo = usePaseo();
  const [menuError, setMenuError] = React.useState("");
  const [sheet, setSheet] = React.useState<"snooze" | "custom" | "labels" | "rename" | "archive" | null>(null);
  const [sheetTop, setSheetTop] = React.useState(viewportMargin);
  const [editValue, setEditValue] = React.useState("");
  const [menuBusy, setMenuBusy] = React.useState(false);
  const flyoutMode = Platform.OS === "web" && !compact;
  const viewport = viewportSize();
  const menuPosition = {
    left: Math.max(viewportMargin, Math.min(anchor.x, viewport.width - menuWidth - viewportMargin)),
    top: Math.max(viewportMargin, Math.min(anchor.y, viewport.height - menuMaxHeight)),
  };
  const flyoutFitsRight = menuPosition.left + 2 * flyoutOffset <= viewport.width;
  const openSheet = (next: "snooze" | "custom" | "labels" | "rename" | "archive", top: number) => {
    // Re-hovering the row of the open sheet must not discard what the user typed in it.
    if (next === sheet) return;
    if (next === "rename") setEditValue(item.title ?? item.name);
    if (next === "labels") setEditValue("");
    if (flyoutMode) setSheetTop(Math.max(viewportMargin, Math.min(top, viewport.height - sheetMaxHeight)));
    setSheet(next);
  };
  const clearSheet = () => setSheet(null);
  const closeMenu = onClose;
  const applySnooze = async (until: string | null) => {
    setMenuBusy(true); setMenuError("");
    try { await paseo.agents.ref(reference).setMetadata({ [snoozedUntilKey]: until }); closeMenu(); }
    catch (cause) { setMenuError(errorText(cause)); }
    finally { setMenuBusy(false); }
  };
  const errorNode = !!menuError && <Text accessibilityRole="alert" style={[s.message, { color: colors.statusDanger }]}>{menuError}</Text>;
  const mainMenu = <>
    <MenuRow colors={colors} disabled={menuBusy} onHoverIn={flyoutMode ? clearSheet : undefined}
      label={item.pinnedAt ? "Unpin workspace" : "Pin workspace"}
      onPress={async () => {
        setMenuBusy(true); setMenuError("");
        try { await paseo.workspaces.ref(workspace).setPinned(!item.pinnedAt); closeMenu(); }
        catch (cause) { setMenuError(errorText(cause)); }
        finally { setMenuBusy(false); }
      }} />
    <MenuRow colors={colors} disabled={pending || menuBusy} onHoverIn={flyoutMode ? clearSheet : undefined}
      label={snoozed ? "Wake thread" : settled ? "Restore thread" : "Settle thread"}
      onPress={() => {
        if (snoozed) { void applySnooze(null); return; }
        closeMenu(); change(reference, !settled, title);
      }} />
    <MenuRow colors={colors} chevron highlight={sheet === "snooze"} label="Snooze"
      onHoverIn={flyoutMode ? top => openSheet("snooze", top) : undefined}
      onPress={top => {
        if (flyoutMode && sheet === "snooze") { setSheet(null); return; }
        openSheet("snooze", top);
      }} />
    <MenuDivider colors={colors} />
    <MenuRow colors={colors} disabled={menuBusy} label="Copy path" onHoverIn={flyoutMode ? clearSheet : undefined}
      onPress={async () => {
        setMenuBusy(true); setMenuError("");
        try { await copyText(item.directory); closeMenu(); }
        catch (cause) { setMenuError(errorText(cause)); }
        finally { setMenuBusy(false); }
      }} />
    <MenuRow colors={colors} chevron highlight={sheet === "rename"} label="Rename workspace"
      onHoverIn={flyoutMode ? top => openSheet("rename", top) : undefined}
      onPress={top => openSheet("rename", top)} />
    <MenuRow colors={colors} chevron highlight={sheet === "labels"} label="Labels"
      onHoverIn={flyoutMode ? top => openSheet("labels", top) : undefined}
      onPress={top => openSheet("labels", top)} />
    <MenuDivider colors={colors} />
    <MenuRow colors={colors} chevron danger icon="Trash2" highlight={sheet === "archive"} label="Archive workspace"
      onHoverIn={flyoutMode ? top => openSheet("archive", top) : undefined}
      onPress={top => openSheet("archive", top)} />
  </>;
  const snoozeSheet = <>
    <Text style={[s.message, { color: colors.foregroundMuted }]}>Hide this chat until</Text>
    {snoozeChoices().map(choice =>
      <MenuRow key={choice.label} colors={colors} disabled={menuBusy} label={choice.label}
        onPress={() => { void applySnooze(choice.until); }} />)}
    <MenuDivider colors={colors} />
    <Pressable accessibilityRole="button" accessibilityLabel="Custom snooze"
      onPress={() => { setEditValue(""); setMenuError(""); setSheet("custom"); }}
      style={[s.menuPrimary, { backgroundColor: colors.accent }]}>
      <Text style={{ color: colors.accentForeground, fontWeight: "600" }}>Custom…</Text>
    </Pressable>
  </>;
  const customSheet = <>
    <Text style={[s.message, { color: colors.foregroundMuted }]}>Snooze for</Text>
    <TextInput accessibilityLabel="Custom duration" value={editValue} onChangeText={setEditValue} autoFocus
      placeholder="45m, 2h, 1d" placeholderTextColor={colors.foregroundMuted} autoCorrect={false} autoCapitalize="none"
      style={[s.menuInput, { color: colors.foreground, borderColor: colors.border }]} />
    <Pressable accessibilityRole="button" accessibilityLabel="Start snooze" disabled={menuBusy}
      onPress={() => {
        const duration = parseSnoozeDuration(editValue);
        if (duration == null) { setMenuError("Use a duration like 45m, 2h or 1d"); return; }
        void applySnooze(new Date(Date.now() + duration).toISOString());
      }}
      style={[s.menuPrimary, { backgroundColor: colors.accent, opacity: menuBusy ? 0.6 : 1 }]}>
      <Text style={{ color: colors.accentForeground, fontWeight: "600" }}>Snooze</Text>
    </Pressable>
  </>;
  const labelsSheet = <>
    <Text style={[s.message, { color: colors.foregroundMuted }]}>Current workspace labels</Text>
    {item.labels.map(label => <MenuRow key={label} colors={colors} disabled={menuBusy} label={"Remove " + label}
      onPress={async () => {
        setMenuBusy(true); setMenuError("");
        try { await paseo.workspaces.ref(workspace).setLabel(label, { assigned: false }); }
        catch (cause) { setMenuError(errorText(cause)); }
        finally { setMenuBusy(false); }
      }} />)}
    <TextInput accessibilityLabel="New label" placeholder="Add label" placeholderTextColor={colors.foregroundMuted}
      value={editValue} onChangeText={setEditValue} style={[s.menuInput, { color: colors.foreground, borderColor: colors.border }]} />
    <MenuRow colors={colors} disabled={menuBusy || !editValue.trim()} label="Add label"
      onPress={async () => {
        setMenuBusy(true); setMenuError("");
        try { await paseo.workspaces.ref(workspace).setLabel(editValue.trim(), { assigned: true }); setEditValue(""); }
        catch (cause) { setMenuError(errorText(cause)); }
        finally { setMenuBusy(false); }
      }} />
  </>;
  const renameSheet = <>
    <Text style={[s.message, { color: colors.foregroundMuted }]}>Workspace name</Text>
    <TextInput accessibilityLabel="Workspace name" value={editValue} onChangeText={setEditValue} autoFocus
      style={[s.menuInput, { color: colors.foreground, borderColor: colors.border }]} />
    <MenuRow colors={colors} disabled={menuBusy || !editValue.trim()} label="Save"
      onPress={async () => {
        setMenuBusy(true); setMenuError("");
        try { await paseo.workspaces.ref(workspace).setTitle(editValue.trim()); closeMenu(); }
        catch (cause) { setMenuError(errorText(cause)); }
        finally { setMenuBusy(false); }
      }} />
  </>;
  const archiveSheet = <>
    <Text style={[s.message, { color: colors.foreground }]}>Archive this workspace and its chats?</Text>
    <MenuRow colors={colors} danger disabled={menuBusy} label="Archive workspace"
      onPress={async () => {
        setMenuBusy(true); setMenuError("");
        try { await paseo.workspaces.ref(workspace).archive(); closeMenu(); }
        catch (cause) { setMenuError(errorText(cause)); }
        finally { setMenuBusy(false); }
      }} />
  </>;
  const sheetNode = sheet === "snooze" ? snoozeSheet : sheet === "custom" ? customSheet
    : sheet === "labels" ? labelsSheet : sheet === "rename" ? renameSheet : archiveSheet;
  return <Modal transparent visible animationType="fade" onRequestClose={closeMenu}>
    <View style={s.menuBackdrop}>
      <Pressable accessibilityRole="button" accessibilityLabel="Close chat menu" onPress={closeMenu} style={s.menuDismiss} />
      <View accessibilityViewIsModal
        style={[s.menuPanel, { backgroundColor: colors.surface1, borderColor: colors.border },
          flyoutMode ? { position: "absolute", left: menuPosition.left, top: menuPosition.top } : { alignSelf: "center" }]}>
        {flyoutMode || !sheet ? mainMenu : sheetNode}
        {(!flyoutMode || !sheet) && errorNode}
        {!flyoutMode && <MenuRow colors={colors} muted label="Cancel" onPress={closeMenu} />}
      </View>
      {flyoutMode && sheet && <View
        style={[s.menuPanel, { backgroundColor: colors.surface1, borderColor: colors.border },
          { position: "absolute", top: sheetTop,
            left: flyoutFitsRight ? menuPosition.left + flyoutOffset : Math.max(viewportMargin, menuPosition.left - flyoutOffset) }]}>
        {sheetNode}
        {errorNode}
      </View>}
    </View>
  </Modal>;
}

function ThreadCard({ reference, workspace, shelf, pending, change, revive, notify, view, title, provider, activity,
  failed, done, attention, snoozedUntil, backgroundCount }: {
  reference: AgentRef; workspace: WorkspaceRef; shelf: Shelf; pending: boolean; change: Change; revive: Revive;
  notify: (message: string) => void; view: Props;
  title: string; provider: string; activity: string; failed: boolean; done: boolean; attention: boolean;
  snoozedUntil: string | null; backgroundCount: number;
}) {
  const item = useWorkspace(workspace);
  const hosts = useHosts();
  const [hover, setHover] = React.useState(false);
  React.useEffect(() => {
    const listener = (key: string | null) => setHover(key === reference.key);
    hoveredThread.listeners.add(listener);
    listener(hoveredThread.key);
    return () => { hoveredThread.listeners.delete(listener); };
  }, [reference.key]);
  const [menuOpen, setMenuOpen] = React.useState(false);
  const [menuAnchor, setMenuAnchor] = React.useState({ x: 0, y: 0 });
  const cardRef = React.useRef<any>(null);
  const [pinBusy, setPinBusy] = React.useState(false);
  const [snoozeBusy, setSnoozeBusy] = React.useState(false);
  const [subagentsOpen, setSubagentsOpen] = React.useState(false);
  const [actionHover, setActionHover] = React.useState(false);
  const subagents = useAgents({
    // Only agents in the parent's own workspace count as subagents; a thread started in another
    // project keeps its own top-level cell.
    where: (agent) => agent.status !== "closed" && agent.workspace.key === workspace.key &&
      (agent.parentAgent?.key === reference.key ||
        agent.labels?.["paseo.parent-agent-id"] === reference.id),
  });
  const paseo = usePaseo();
  const hasItem = item != null;
  // The card view only exists once its workspace has loaded, so rebind when it appears.
  React.useEffect(() => onCardPointer(cardRef.current, {
    contextMenu: position => { setMenuAnchor(position); setMenuOpen(true); },
    enter: () => setHoveredThread(reference.key),
    leave: () => { if (hoveredThread.key === reference.key) setHoveredThread(null); },
  }), [hasItem, reference.key]);
  const [backgroundItems, setBackgroundItems] = React.useState<readonly {
    id: string; kind: string; description: string | null; command?: string; startedAt: string;
  }[]>([]);
  // The chip count comes from the snapshot; the item list is only read while the panel is unfolded.
  const watchBackground = subagentsOpen && backgroundCount > 0;
  React.useEffect(() => {
    if (!watchBackground) {
      setBackgroundItems([]);
      return;
    }
    return paseo.agents.ref(reference).backgroundWork.subscribe(setBackgroundItems, { onError: () => {} });
  }, [watchBackground, reference, paseo]);
  // Snoozed rows count down; memoized rows would otherwise only refresh on agent updates.
  useNow(shelf === "snoozed" ? 30000 : null);
  if (!item) return null;
  const { colors } = view.theme;
  const selected = view.active.agent?.key === reference.key;
  const working = shelf === "working";
  const settled = shelf === "settled";
  const snoozed = shelf === "snoozed";
  const compactRow = settled || snoozed;
  const card = !compactRow && (working || done);
  const brand = providerBrand(provider);
  const age = formatAge(activity);
  const status = settled ? "Settled" : snoozed ? "Snoozed" : failed ? "Failed" : working ? "Working" : done ? "Done" : attention ? "Needs attention" : age;
  const snoozeLabel = snoozedUntil == null ? "" : formatRemaining(snoozedUntil);
  const project = item.projectDisplayName;
  const badge = projectBadgeColors(project);
  const host = hosts.find(entry => entry.serverId === reference.hostId)?.label ?? item.name;
  const action = snoozed ? "Wake" : settled ? "Restore" : "Settle";
  return <>
  {compactRow && <DraftReviver reference={reference} revive={revive} />}
  <View ref={cardRef} style={[s.card, { backgroundColor: selected || hover ? colors.surface2 : colors.surface0 }]}>
    <Pressable accessibilityRole="button" accessibilityLabel={[title, project, provider, status].join(", ")}
      accessibilityState={{ selected }} onPress={() => view.navigation.openAgent(reference)}
      onLongPress={() => { if (Platform.OS !== "web") setMenuOpen(true); }}
      style={{ paddingHorizontal: 10, paddingVertical: compactRow ? 5 : 8 }}>
      <View style={s.line}>
        <View style={[s.initials, { backgroundColor: badge.background }]}>
          <Text style={{ fontSize: 9, fontWeight: "700", color: badge.foreground }}>
            {project.slice(0, 2).toUpperCase()}
          </Text>
        </View>
        {item.pinnedAt && <Icon icon={pinFilled} size={11} color={colors.foregroundMuted} />}
        {compactRow ? <View style={s.grow}>
          <Text numberOfLines={1} style={{ fontSize: 13, fontWeight: selected ? "600" : "400", color: colors.foreground }}>{title}</Text>
          <Text numberOfLines={1} style={[s.small, { color: colors.foregroundMuted }]}>{project}</Text>
        </View> : <Text numberOfLines={1} style={[s.small, s.grow, { color: colors.foregroundMuted }]}>{project}</Text>}
        <View style={{ marginRight: hover || Platform.OS !== "web" ? 56 : 0 }}>
          {compactRow ? <Text style={[s.small, { color: colors.foregroundMuted }]}>{settled ? age : snoozeLabel}</Text> :
            <StatusIndicator failed={failed} working={working} done={done} attention={attention} age={age}
              workingSince={item.status === "running" ? item.statusEnteredAt : null} colors={colors} />}
        </View>
      </View>
      {!compactRow && <>
        <Text numberOfLines={1} style={[s.title, { color: colors.foreground, fontWeight: selected || done ? "600" : "400" }]}>{title}</Text>
        <View style={[s.line, { minHeight: 16 }]}>
          {card && <Icon name="Server" size={13} color={colors.foregroundMuted} />}
          <Text numberOfLines={1} style={[s.small, s.grow, { color: colors.foregroundMuted }]}>
            {card ? host : item.branch ? "\u2442  " + item.branch : item.name}
          </Text>
          {subagents.length > 0 && <FoldChip icon="Bot" count={subagents.length} chevron
            label={subagents.length + " subagents"} open={subagentsOpen}
            toggle={() => setSubagentsOpen(open => !open)} colors={colors} tint={badge} />}
          {backgroundCount > 0 && <FoldChip icon="Activity" count={backgroundCount}
            label={backgroundCount + " background tasks"} open={subagentsOpen}
            toggle={() => setSubagentsOpen(open => !open)} colors={colors} tint={badge} />}
          <View accessibilityRole="image" accessibilityLabel={provider}>
            <Icon icon={brand ?? "Bot"} size={15} color={colors.foregroundMuted} />
          </View>
        </View>
      </>}
    </Pressable>
    {menuOpen && <ThreadMenu reference={reference} workspace={workspace} item={item} title={title}
      settled={settled} snoozed={snoozed} pending={pending} change={change} anchor={menuAnchor}
      compact={view.layout.compact} colors={colors} onClose={() => setMenuOpen(false)} />}
    {(hover || Platform.OS !== "web") && <>
      <Pressable accessibilityRole="button" accessibilityLabel={(item.pinnedAt ? "Unpin " : "Pin ") + title}
        disabled={pinBusy} onPress={async () => {
          setPinBusy(true);
          try { await paseo.workspaces.ref(workspace).setPinned(!item.pinnedAt); }
          catch (cause) {
            notify("Could not " + (item.pinnedAt ? "unpin " : "pin ") + title + ". " +
              errorText(cause));
          }
          finally { setPinBusy(false); }
        }}
        style={[s.action, s.actionPin, { opacity: pinBusy ? 0.45 : 1 }]}>
        <Icon icon={item.pinnedAt ? pinFilled : "Pin"} size={14} color={colors.foregroundMuted} />
      </Pressable>
      <Pressable accessibilityRole="button" accessibilityLabel={action + " " + title}
        disabled={pending || snoozeBusy} onPress={async () => {
          if (!snoozed) {
            change(reference, !settled, title);
            return;
          }
          setSnoozeBusy(true);
          try { await paseo.agents.ref(reference).setMetadata({ [snoozedUntilKey]: null }); }
          catch (cause) {
            notify("Could not wake " + title + ". " + errorText(cause));
          }
          finally { setSnoozeBusy(false); }
        }}
        onHoverIn={() => setActionHover(true)} onHoverOut={() => setActionHover(false)}
        style={[s.action, { opacity: pending || snoozeBusy ? 0.45 : 1 }]}>
        <Icon name={snoozed ? "AlarmClock" : settled ? "Undo2" : "Check"} size={14}
          color={!actionHover ? colors.foregroundMuted : snoozed || settled ? colors.foreground : colors.statusSuccess} />
      </Pressable>
    </>}
  </View>
    {subagentsOpen && (subagents.length > 0 || backgroundCount > 0) && <View style={s.subagents}>
      {subagents.map(child => <SubagentRow key={child.key} reference={child} view={view} />)}
      {backgroundItems.map(task => <Pressable key={task.id} accessibilityRole="button"
        accessibilityLabel={(task.description ?? task.command ?? task.kind) + ", running"}
        onPress={() => view.navigation.openAgent(reference)} style={s.subagentRow}>
        <Icon name={task.command ? "Terminal" : "Activity"} size={12} color={colors.foregroundMuted} />
        <Text numberOfLines={1} style={[s.small, s.grow, { color: colors.foregroundMuted }]}>
          {task.description ?? task.command ?? task.kind}
        </Text>
        <Text style={[s.small, { color: colors.foregroundMuted }]}>
          {formatAge(task.startedAt)}
        </Text>
      </Pressable>)}
      {backgroundCount > 0 && backgroundItems.length === 0 && <Pressable accessibilityRole="button"
        accessibilityLabel={backgroundCount + " background tasks, open thread"}
        onPress={() => view.navigation.openAgent(reference)} style={s.subagentRow}>
        <Icon name="Activity" size={12} color={colors.foregroundMuted} />
        <Text style={[s.small, s.grow, { color: colors.foregroundMuted }]}>
          {backgroundCount} background task{backgroundCount === 1 ? "" : "s"} running
        </Text>
        <Icon name="ChevronRight" size={12} color={colors.foregroundMuted} />
      </Pressable>}
    </View>}
  </>;
}

function ProjectChoice({ project, selected, colors, pick }: {
  project: ProjectRef; selected: boolean; colors: Colors; pick: (name: string) => void;
}) {
  const item = useProject(project);
  if (!item) return null;
  return <Pressable accessibilityRole="button" accessibilityState={{ selected }}
    onPress={() => pick(item.displayName)} style={[s.projectRow, selected && { backgroundColor: colors.surface2 }]}>
    <Icon name={selected ? "FolderCheck" : "Folder"} size={15} color={colors.foregroundMuted} />
    <Text numberOfLines={1} style={[s.projectLabel, { color: colors.foreground }]}>{item.displayName}</Text>
  </Pressable>;
}

function ShelfButton({ label, count, open, toggle, view }: {
  label: string; count: number; open: boolean; toggle: () => void; view: Props;
}) {
  const { colors } = view.theme;
  return <Pressable accessibilityRole="button" accessibilityLabel={label + ", " + count}
    accessibilityState={{ expanded: open }} onPress={toggle}
    style={[s.toggle, { minHeight: view.layout.compact ? 44 : 36, borderColor: colors.border, backgroundColor: colors.surface0 }]}>
    <Text style={[s.label, s.grow, { color: colors.foregroundMuted }]}>{label}</Text>
    <Text style={[s.label, { color: colors.foregroundMuted }]}>{count}</Text>
    <Icon name={open ? "ChevronDown" : "ChevronRight"} size={12} color={colors.foregroundMuted} />
  </Pressable>;
}

function ThreadGroup({ project, bracket, colors, children }: {
  project?: ProjectRef; bracket: boolean; colors: Colors; children: React.ReactNode;
}) {
  if (!bracket) return <>{children}</>;
  return project ? <ProjectGroupBracket project={project} colors={colors}>{children}</ProjectGroupBracket>
    : <BracketGroup color={colors.border}>{children}</BracketGroup>;
}

function ProjectGroupBracket({ project, colors, children }: {
  project: ProjectRef; colors: Colors; children: React.ReactNode;
}) {
  const item = useProject(project);
  return <BracketGroup color={item ? projectBadgeColors(item.displayName).background : colors.border}>
    {children}
  </BracketGroup>;
}

function BracketGroup({ color, children }: { color: string; children: React.ReactNode }) {
  return <View style={s.group}>
    <View style={[s.bracketRail, { backgroundColor: color }]} />
    <View style={[s.bracketStub, s.bracketTop, { backgroundColor: color }]} />
    <View style={[s.bracketStub, s.bracketBottom, { backgroundColor: color }]} />
    {children}
  </View>;
}

function Inbox(view: Props) {
  const { colors } = view.theme;
  React.useEffect(dockNavigation, []);
  const paseo = usePaseo();
  const [scope, setScope] = React.useState<{ key: string; name: string } | null>(null);
  const [search, setSearch] = React.useState("");
  const [searchFocused, setSearchFocused] = React.useState(false);
  const [picker, setPicker] = React.useState(false);
  const [projectSearch, setProjectSearch] = React.useState("");
  const [workingOpen, setWorkingOpen] = React.useState(true);
  const [settledOpen, setSettledOpen] = React.useState(true);
  const [snoozedOpen, setSnoozedOpen] = React.useState(false);
  // Re-evaluates shelf grouping so expired snoozes move back to the inbox.
  useNow(30000);
  const [error, setError] = React.useState("");
  const [pending, setPending] = React.useState<ReadonlyMap<string, boolean>>(new Map());
  const locks = React.useRef(new Set<string>());
  // The single path that un-settles or wakes a chat on its own. Shares the settle lock so it cannot race
  // a settle in flight, and reports failures instead of retrying on every update.
  const revive: Revive = React.useCallback(async (reference) => {
    if (locks.current.has(reference.key)) return;
    locks.current.add(reference.key);
    try {
      await paseo.agents.ref(reference).setMetadata({ [settledKey]: null, [settledAtKey]: null, [snoozedUntilKey]: null });
    } catch (cause) {
      setError("Could not return a chat to the inbox. " + errorText(cause));
    } finally {
      locks.current.delete(reference.key);
    }
  }, [paseo]);
  // A settled or snoozed chat comes back when a new turn starts, meaning it was seen idle and is now running.
  // A chat settled while still running stays settled until its turn ends and another one begins.
  const parked = useAgents({
    where: agent => !agent.background &&
      (agent.metadata?.[settledKey] === true || typeof agent.metadata?.[snoozedUntilKey] === "string"),
    groupBy: agent => agent.status === "running" || agent.status === "initializing" ? "running" : "idle",
  });
  const idleParked = React.useRef<ReadonlySet<string> | null>(null);
  React.useEffect(() => {
    const previous = idleParked.current;
    idleParked.current = new Set(parked.find(group => group.key === "idle")?.items.map(ref => ref.key) ?? []);
    if (!previous) return;
    for (const reference of parked.find(group => group.key === "running")?.items ?? []) {
      if (previous.has(reference.key)) void revive(reference);
    }
  }, [parked, revive]);
  const query = search.trim().toLowerCase();
  const projectQuery = projectSearch.trim().toLowerCase();
  const projects = useProjects({ orderBy: "displayName" });
  const matchingProjects = useProjects({
    orderBy: "displayName", where: project => project.displayName.toLowerCase().includes(projectQuery),
  });
  const selectedProject = projects.find(project => project.key === scope?.key);
  const pinnedWorkspaces = useWorkspaces({ where: item => item.pinnedAt !== null });
  const pinnedKeys = React.useMemo(() => new Set(pinnedWorkspaces.map(item => item.key)), [pinnedWorkspaces]);
  const workspaceGroups = useWorkspaces({ groupBy: item => item.project.key });
  const projectByWorkspace = React.useMemo(() => {
    const lookup = new Map<string, string>();
    for (const group of workspaceGroups) {
      for (const workspace of group.items) lookup.set(workspace.key, group.key);
    }
    return lookup;
  }, [workspaceGroups]);
  const isSettled = (key: string, stored: unknown) => pending.get(key) ?? (stored === true);
  const isSnoozed = (stored: unknown) => {
    const until = typeof stored === "string" ? Date.parse(stored) : Number.NaN;
    return Number.isFinite(until) && until > Date.now();
  };
  const listed = (agent: PluginAgentSnapshot) => !agent.background
    && (!query || (agent.title || "Untitled thread").toLowerCase().includes(query))
    && (isSettled(agent.ref.key, agent.metadata?.[settledKey]) ||
      (projectByWorkspace.has(agent.workspace.key) &&
        (!selectedProject || projectByWorkspace.get(agent.workspace.key) === selectedProject.key)));
  const listedByWorkspace = useAgents({ where: listed, groupBy: agent => agent.workspace.key });
  const listedWorkspace = React.useMemo(() => {
    const lookup = new Map<string, string>();
    for (const group of listedByWorkspace) {
      for (const ref of group.items) { lookup.set(ref.key, group.key); lookup.set(ref.id, group.key); }
    }
    return lookup;
  }, [listedByWorkspace]);
  // A subagent shown under its parent's Bot chip is not listed again in the shelves. Same rule as the
  // chip: the parent must be listed and in the same workspace.
  const underParent = (agent: PluginAgentSnapshot) => {
    if (agent.status === "closed") return false;
    const parent = agent.parentAgent?.key ?? agent.labels?.["paseo.parent-agent-id"] ?? "";
    return listedWorkspace.get(parent) === agent.workspace.key;
  };
  // Chats settled before settledAt existed fall back to their last activity; a settle still in flight counts as now.
  const settledTime = (agent: PluginAgentSnapshot) => {
    const stored = agent.metadata?.[settledAtKey];
    if (typeof stored === "string" && Number.isFinite(Date.parse(stored))) return Date.parse(stored);
    if (pending.get(agent.ref.key) === true) return Date.now();
    return Date.parse(agent.lastActivityAt) || 0;
  };
  const shelves = useAgents({
    where: agent => listed(agent) && !underParent(agent),
    orderBy: (left, right) => {
      const leftSettled = isSettled(left.ref.key, left.metadata?.[settledKey]);
      const rightSettled = isSettled(right.ref.key, right.metadata?.[settledKey]);
      if (leftSettled !== rightSettled) return Number(leftSettled) - Number(rightSettled);
      // Settled chats: most recently settled first, ignoring pins and projects.
      if (leftSettled) return settledTime(right) - settledTime(left);
      const pinOrder = Number(pinnedKeys.has(right.workspace.key)) - Number(pinnedKeys.has(left.workspace.key));
      return pinOrder || right.createdAt.localeCompare(left.createdAt);
    },
    groupBy: agent => {
      if (isSnoozed(agent.metadata?.[snoozedUntilKey])) return "snoozed";
      if (isSettled(agent.ref.key, agent.metadata?.[settledKey])) {
        return "settled";
      }
      if (agentPhase(agent).working) return "working";
      return "inbox:" + (projectByWorkspace.get(agent.workspace.key) ?? "");
    },
  });

  function closePicker() {
    setPicker(false);
    setProjectSearch("");
  }

  function closeSidebarView() {
    if (Platform.OS !== "web" || !closeSidebar()) view.dismiss();
  }

  function openHome() {
    if (openNewChat()) return;
    if (selectedProject) view.navigation.openProject(selectedProject);
    else setError("Enable New workspace in Settings > Sidebar to open the home screen.");
  }

  const change: Change = React.useCallback(async (agent, settled, title) => {
    if (locks.current.has(agent.key)) return;
    locks.current.add(agent.key);
    setPending(previous => new Map(previous).set(agent.key, settled));
    setError("");
    try {
      await paseo.agents.ref(agent).setMetadata({
        [settledKey]: settled || null, [settledAtKey]: settled ? new Date().toISOString() : null,
      });
    } catch (cause) {
      setError("Could not " + (settled ? "settle " : "restore ") + title + ". " +
        errorText(cause));
    } finally {
      locks.current.delete(agent.key);
      setPending(previous => {
        const next = new Map(previous);
        next.delete(agent.key);
        return next;
      });
    }
  }, [paseo]);

  const workingCount = shelves.find(group => group.key === "working")?.items.length ?? 0;
  const settledChats = shelves.find(group => group.key === "settled")?.items ?? [];
  const settledCount = settledChats.length;
  const snoozedCount = shelves.find(group => group.key === "snoozed")?.items.length ?? 0;
  const renderChat = (reference: AgentRef, shelf: Shelf) =>
    <ThreadRow key={reference.key} reference={reference} shelf={shelf} pending={pending.has(reference.key)}
      change={change} revive={revive} notify={setError} view={view} />;
  const rows = (shelf: "inbox" | "working" | "snoozed") => shelves.find(group => group.key === shelf)?.items.map(reference =>
    renderChat(reference, shelf));
  const inboxGroups = shelves
    .filter(group => group.key.startsWith("inbox:"))
    .map(group => [group.key.slice("inbox:".length), group.items] as const);

  const compactSections: React.ReactNode[] = [];
  const compactSticky: number[] = [];
  if (view.layout.compact) {
    compactSections.push(<View key="inbox">
      {inboxGroups.map(([projectKey, members]) =>
        <ThreadGroup key={projectKey} project={projects.find(entry => entry.key === projectKey)}
          colors={colors} bracket={members.length > 1}>
          {members.map(reference => renderChat(reference, "inbox"))}
        </ThreadGroup>)}
      {query && shelves.length === 0 ? <Text style={[s.message, { color: colors.foregroundMuted }]}>No matching chats</Text> : null}
    </View>);
    if (workingCount > 0) {
      compactSticky.push(compactSections.length);
      compactSections.push(<ShelfButton key="working" label="Working" count={workingCount} open={workingOpen}
        toggle={() => setWorkingOpen(open => !open)} view={view} />);
      if (workingOpen) compactSections.push(<View key="working-body">{rows("working")}</View>);
    }
    compactSticky.push(compactSections.length);
    compactSections.push(<ShelfButton key="settled" label="Settled" count={settledCount} open={settledOpen}
      toggle={() => setSettledOpen(open => !open)} view={view} />);
    if (settledOpen) compactSections.push(<View key="settled-body">
      {settledChats.map(reference => renderChat(reference, "settled"))}
      {settledCount === 0 && <Text style={[s.message, { color: colors.foregroundMuted }]}>
        {query ? "No matching settled chats" : "No settled chats yet"}
      </Text>}
    </View>);
    if (snoozedCount > 0) {
      compactSticky.push(compactSections.length);
      compactSections.push(<ShelfButton key="snoozed" label="Snoozed" count={snoozedCount} open={snoozedOpen}
        toggle={() => setSnoozedOpen(open => !open)} view={view} />);
      if (snoozedOpen) compactSections.push(<View key="snoozed-body">{rows("snoozed")}</View>);
    }
  }

  return <View testID="thread-inbox-layout" style={[s.panel, { backgroundColor: colors.surface0 }]}>
    {!view.layout.compact && <View style={s.header}>
      <Pressable accessibilityRole="button" accessibilityLabel="Close sidebar" style={s.iconButton} onPress={closeSidebarView}>
        <Icon name="PanelLeftClose" size={16} color={colors.foregroundMuted} />
      </Pressable>
      <Pressable accessibilityRole="button" accessibilityLabel="Go to Paseo home" style={s.brand} onPress={openHome}>
        <Icon icon={paseoLogo} size={21} color={colors.foreground} />
        <Text style={{fontSize:15, fontWeight:"600", color:colors.foreground}}>Paseo</Text>
      </Pressable>
      {Platform.OS === "web" && <>
        <Pressable accessibilityRole="button" accessibilityLabel="Go back" style={s.iconButton}
          onPress={() => navigateHistory("back")}><Icon name="ArrowLeft" size={15} color={colors.foregroundMuted} /></Pressable>
        <Pressable accessibilityRole="button" accessibilityLabel="Go forward" style={s.iconButton}
          onPress={() => navigateHistory("forward")}><Icon name="ArrowRight" size={15} color={colors.foregroundMuted} /></Pressable>
      </>}
    </View>}
    <View style={s.toolbar}>
      {view.layout.compact && <>
        <Pressable accessibilityRole="button" accessibilityLabel="Close sidebar" style={s.iconButton} onPress={closeSidebarView}>
          <Icon name="PanelLeftClose" size={16} color={colors.foregroundMuted} />
        </Pressable>
        <Pressable accessibilityRole="button" accessibilityLabel="Go to Paseo home" style={s.iconButton} onPress={openHome}>
          <Icon icon={paseoLogo} size={21} color={colors.foreground} />
        </Pressable>
      </>}
      <View style={[s.search, { backgroundColor: colors.surface2 }, searchFocused && { borderColor: colors.accent }]}>
        <Icon name="Search" size={14} color={colors.foregroundMuted} />
        <TextInput accessibilityLabel="Search chats" placeholder="Search" value={search} onChangeText={setSearch}
          onFocus={() => setSearchFocused(true)} onBlur={() => setSearchFocused(false)}
          placeholderTextColor={colors.foregroundMuted} autoCorrect={false} autoCapitalize="none"
          style={[s.searchInput, { color: colors.foreground }]} />
        {search !== "" && <Pressable accessibilityRole="button" accessibilityLabel="Clear search"
          onPress={() => setSearch("")} style={s.iconButton}><Icon name="X" size={14} color={colors.foregroundMuted} /></Pressable>}
      </View>
      <Pressable accessibilityRole="button" accessibilityLabel={selectedProject && scope ? "Projects, " + scope.name : "Projects"}
        accessibilityState={{ expanded: picker }} onPress={() => picker ? closePicker() : setPicker(true)} style={s.iconButton}>
        <Icon name="Folder" size={16} color={selectedProject ? colors.accent : colors.foregroundMuted} />
      </Pressable>
      {Platform.OS === "web" && <>
        <Pressable accessibilityRole="button" accessibilityLabel="Sidebar navigation" testID="thread-inbox-navigation"
          onPress={closePicker} style={s.iconButton}><Icon name="Menu" size={16} color="#fff" /></Pressable>
        <Pressable accessibilityRole="button" accessibilityLabel="New chat" style={s.iconButton}
          onPress={() => {
            closePicker();
            if (openNewChat()) return;
            if (selectedProject) view.navigation.openProject(selectedProject);
            else setError("Enable New workspace in Settings > Sidebar to start a new chat here.");
          }}><Icon name="SquarePen" size={16} color={colors.foreground} /></Pressable>
      </>}
    </View>
    {picker && <View style={[s.projectPicker, { backgroundColor: colors.surface0, borderColor: colors.border }]}>
      <View style={[s.projectSearch, { borderColor: colors.accent }]}>
        <Icon name="Search" size={14} color={colors.foregroundMuted} />
        <TextInput autoFocus accessibilityLabel="Search projects" placeholder="Search projects..."
          value={projectSearch} onChangeText={setProjectSearch} placeholderTextColor={colors.foregroundMuted}
          autoCorrect={false} autoCapitalize="none" style={[s.searchInput, { color: colors.foreground }]} />
      </View>
      <ScrollView keyboardShouldPersistTaps="handled">
        {Platform.OS === "web" && <Pressable accessibilityRole="button" style={s.projectRow}
          onPress={() => {
            if (openAddProject()) closePicker();
            else setError("Add project is unavailable");
          }}>
          <Icon name="FolderPlus" size={15} color={colors.foregroundMuted} />
          <Text style={[s.projectLabel, { color: colors.foreground }]}>Add project</Text>
        </Pressable>}
        <Pressable accessibilityRole="button" accessibilityState={{ selected: !selectedProject }}
          onPress={() => { setScope(null); closePicker(); }}
          style={[s.projectRow, !selectedProject && { backgroundColor: colors.surface2 }]}>
          <Icon name={selectedProject ? "Folder" : "FolderCheck"} size={15} color={colors.foregroundMuted} />
          <Text style={[s.projectLabel, { color: colors.foreground }]}>All projects</Text>
        </Pressable>
        {matchingProjects.map(project => <ProjectChoice key={project.key} project={project} colors={colors}
          selected={selectedProject?.key === project.key} pick={name => { setScope({ key: project.key, name }); closePicker(); }} />)}
        {matchingProjects.length === 0 && <Text style={[s.message, { color: colors.foregroundMuted }]}>
          {projectQuery ? "No matching projects" : "No projects yet"}
        </Text>}
      </ScrollView>
    </View>}
    {view.layout.compact ? <ScrollView style={s.grow} stickyHeaderIndices={compactSticky}
        contentContainerStyle={s.list} keyboardShouldPersistTaps="handled">
      {compactSections}
    </ScrollView> : <>
      <ScrollView style={s.grow} contentContainerStyle={s.list} keyboardShouldPersistTaps="handled">
        {inboxGroups.map(([projectKey, members]) =>
          <ThreadGroup key={projectKey} project={projects.find(entry => entry.key === projectKey)}
            colors={colors} bracket={members.length > 1}>
            {members.map(reference => renderChat(reference, "inbox"))}
          </ThreadGroup>)}
        {query && shelves.length === 0 ? <Text style={[s.message, { color: colors.foregroundMuted }]}>No matching chats</Text> : null}
      </ScrollView>
      {workingCount > 0 && <>
        <ShelfButton label="Working" count={workingCount} open={workingOpen} toggle={() => setWorkingOpen(open => !open)} view={view} />
        {workingOpen && <ScrollView style={s.drawer} contentContainerStyle={s.list}>{rows("working")}</ScrollView>}
      </>}
      <ShelfButton label="Settled" count={settledCount} open={settledOpen} toggle={() => setSettledOpen(open => !open)} view={view} />
      {settledOpen && <ScrollView style={s.drawer} contentContainerStyle={s.list} keyboardShouldPersistTaps="handled">
        {settledChats.map(reference => renderChat(reference, "settled"))}
        {settledCount === 0 && <Text style={[s.message, { color: colors.foregroundMuted }]}>
          {query ? "No matching settled chats" : "No settled chats yet"}
        </Text>}
      </ScrollView>}
      {snoozedCount > 0 && <>
        <ShelfButton label="Snoozed" count={snoozedCount} open={snoozedOpen} toggle={() => setSnoozedOpen(open => !open)} view={view} />
        {snoozedOpen && <ScrollView style={s.drawer} contentContainerStyle={s.list}>{rows("snoozed")}</ScrollView>}
      </>}
    </>}
    {!!error && <Text accessibilityRole="alert" style={[s.message, { color: colors.statusDanger }]}>{error}</Text>}
  </View>;
}

const s = StyleSheet.create({
  panel: { flex: 1, minHeight: 0 },
  menuBackdrop: { flex: 1, justifyContent: "center", padding: 8 },
  menuDismiss: { ...StyleSheet.absoluteFillObject },
  menuPanel: { width: 216, borderRadius: 10, borderWidth: StyleSheet.hairlineWidth, paddingVertical: 6 },
  menuItem: { minHeight: 32, flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 10, marginHorizontal: 6, borderRadius: 6 },
  menuInput: { minHeight: 38, marginHorizontal: 6, paddingHorizontal: 8, borderWidth: 1, borderRadius: 6 },
  menuDivider: { height: StyleSheet.hairlineWidth, marginVertical: 5, marginHorizontal: 10 },
  menuPrimary: { minHeight: 34, marginHorizontal: 6, borderRadius: 6, alignItems: "center", justifyContent: "center" },
  grow: { flex: 1, minWidth: 0 },
  header: { flexDirection:"row", alignItems:"center", paddingHorizontal:8, minHeight:40 },
  brand: { flex:1, flexDirection:"row", alignItems:"center", gap:7, paddingLeft:4 },
  toolbar: { flexDirection: "row", alignItems: "center", paddingHorizontal: 8, minHeight: 38 },
  search: { flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 7, paddingLeft: 6,
    borderRadius: 7, borderWidth: 1, borderColor: "transparent" },
  searchInput: { flex: 1, minWidth: 0, minHeight: 32, fontSize: 13, paddingVertical: 5 },
  iconButton: { width: 29, height: 34, alignItems: "center", justifyContent: "center" },
  projectPicker: { marginHorizontal: 4, maxHeight: "55%", borderRadius: 6, borderWidth: StyleSheet.hairlineWidth },
  projectSearch: { flexDirection: "row", alignItems: "center", paddingHorizontal: 8, gap: 4, borderBottomWidth: 1 },
  projectRow: { minHeight: 32, flexDirection: "row", gap: 8, alignItems: "center", paddingHorizontal: 8, borderRadius: 4 },
  projectLabel: { flex: 1, fontSize: 13, fontWeight: "500" },
  list: { paddingHorizontal: 6, paddingVertical: 4 },
  card: { marginHorizontal: 4, marginVertical: 1, borderRadius: 6 },
  line: { flexDirection: "row", alignItems: "center", minHeight: 20, gap: 6 },
  initials: { minWidth: 18, borderRadius: 4, height: 16, justifyContent: "center", alignItems: "center" },
  status: { flexDirection: "row", alignItems: "center", gap: 4 },
  statusLabel: { fontSize: 12, fontWeight: "600" },
  title: { fontSize: 14, lineHeight: 20, marginVertical: 2 },
  small: { fontSize: 11, lineHeight: 16 },
  action: { position: "absolute", right: 2, top: 2, width: 30, height: 30, alignItems: "center", justifyContent: "center" },
  actionPin: { right: 32 },
  chip: { flexDirection: "row", alignItems: "center", gap: 3, borderRadius: 999, paddingHorizontal: 5, minHeight: 16 },
  subagents: { paddingLeft: 22, paddingRight: 4, paddingVertical: 2 },
  subagentRow: { flexDirection: "row", alignItems: "center", gap: 6, minHeight: 26, paddingHorizontal: 10,
    paddingVertical: 4, marginVertical: 1, borderRadius: 6 },
  subagentTitle: { fontSize: 12, lineHeight: 18 },
  toggle: { flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 14 },
  label: { fontSize: 12, fontWeight: "500" },
  drawer: { flexGrow: 0, maxHeight: "40%" },
  message: { padding: 8, fontSize: 12 },
  group: { paddingLeft: 10 },
  bracketRail: { position: "absolute", left: 1, top: 0, bottom: 0, width: 2, borderRadius: 1 },
  bracketStub: { position: "absolute", left: 1, width: 9, height: 2, borderRadius: 1 },
  bracketTop: { top: 0 },
  bracketBottom: { bottom: 0 },
});

export default function contribute(client: PluginClientContext) {
  return client.addSidebarView({ id: "inbox", title: "T3-Sidebar", Component: Inbox });
}

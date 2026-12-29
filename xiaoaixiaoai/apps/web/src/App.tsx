import { useWorkspace, type Workbench } from "./lib/workspace";
import { ActivityCenter } from "./components/ActivityCenter";
import { Companion } from "./components/Companion";
import { Daybook } from "./components/Daybook";
import { canReadImage, type ImageQuote } from "../../../packages/protocol/src/artwork-view.ts";
import { ChatHistory } from "./components/ChatHistory";
import { currentReplyQuote } from "../../../packages/protocol/src/chat-presentation.ts";
import { formatQuotedMessage, type ReplyQuote } from "../../../packages/protocol/src/quote.ts";
import avatar from "../../mobile/assets/brand/aimisi-avatar.png";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  effectiveAgentStatus,
  STATUS_ORDER,
  type Agent,
  type AgentStatus,
  type AssistantItem,
  type AssistantMemoryItem,
  type AssistantPersonaConfig,
  type Device,
  type LedgerState,
  type PersonaPresetSummary,
  type ServerFrame,
} from "@xiaoaixiaoai/protocol";
import {
  Bell,
  BellOff,
  BookHeart,
  Check,
  Copy,
  LayoutDashboard,
  Loader2,
  LogOut,
  Mic,
  Moon,
  Phone,
  Plus,
  QrCode,
  Send,
  ShieldCheck,
  Square,
  Sun,
  Trash2,
  Volume2,
  VolumeX,
  Wallet,
  X,
} from "lucide-react";
import { createRelayApi, loadAuth, saveAuth, type StoredAuth } from "./lib/api";
import { base64ToBytes, PcmStreamPlayer, VoiceNoteRecorder, WebLiveCall, type LiveCallSnapshot } from "./lib/audio";
import { RelaySocket, type WsStatus } from "./lib/relay-ws";
import { AgentInspector } from "./components/AgentInspector";
import { CallOverlay } from "./components/CallOverlay";
import { LedgerView } from "./components/LedgerView";
import { LoginView } from "./components/LoginView";
import { MemoryProfileView } from "./components/MemoryProfileView";
import { NewSessionModal } from "./components/NewSessionModal";

type NavTab = "activity" | "agenda" | "console" | "ledger" | "memory";
type StatusFilter = "all" | "blocked" | "working" | "done" | "idle";

const STATUS_LABEL: Record<AgentStatus, string> = {
  blocked: "需要你",
  working: "工作中",
  done: "已完成",
  idle: "空闲",
  unknown: "未知",
};

function fmtRel(ts: number): string {
  const diff = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diff < 60) return "刚刚";
  if (diff < 3600) return `${Math.floor(diff / 60)}分钟前`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}小时前`;
  return `${Math.floor(diff / 86400)}天前`;
}

class ViewErrorBoundary extends React.Component<
  { resetKey: string; onBack: () => void; children: React.ReactNode },
  { error: Error | null }
> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidUpdate(prevProps: { resetKey: string }) {
    if (prevProps.resetKey !== this.props.resetKey && this.state.error) {
      this.setState({ error: null });
    }
  }

  render() {
    if (this.state.error) {
      return (
        <div className="page-scroll" style={{ display: "flex", alignItems: "center", justifyContent: "center" }}>
          <div className="card" style={{ maxWidth: 460, textAlign: "center" }}>
            <h3 style={{ color: "var(--error)" }}>当前面板渲染出错</h3>
            <div style={{ fontSize: 13, color: "var(--muted)", marginBottom: 14, wordBreak: "break-word" }}>
              {this.state.error.message}
            </div>
            <div style={{ display: "flex", justifyContent: "center", gap: 8 }}>
              <button type="button" className="icon-btn" onClick={() => this.setState({ error: null })}>
                重试当前页面
              </button>
              <button
                type="button"
                className="icon-btn primary"
                onClick={() => {
                  this.setState({ error: null });
                  this.props.onBack();
                }}
              >
                返回总控台
              </button>
            </div>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

export function App({ workbench }: { workbench?: Workbench } = {}) {
  const [auth, setAuth] = useState<StoredAuth | null>(() => workbench?.auth ?? loadAuth());
  const [theme, setTheme] = useState<"light" | "dark">(() => {
    const saved = localStorage.getItem("xiaoaixiaoai.web.theme");
    if (saved === "dark" || saved === "light") return saved;
    return window.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  });
  const [tab, setTab] = useState<NavTab>("console");
  const [wsStatus, setWsStatus] = useState<WsStatus>("disconnected");
  const [devices, setDevices] = useState<Device[]>([]);
  const [agents, setAgents] = useState<Agent[]>([]);
  const [focus, setFocus] = useState<string>();
  const [side, setSide] = useState(false);
  const [jump, setJump] = useState<string>();
  const [busyLabel, setBusyLabel] = useState<string | undefined>(undefined);
  const [profile, setProfile] = useState<AssistantPersonaConfig | null>(null);
  const [presets, setPresets] = useState<PersonaPresetSummary[]>([]);
  const [memories, setMemories] = useState<AssistantMemoryItem[]>([]);
  const [ledger, setLedger] = useState<LedgerState | null>(null);

  const [selection, selectAgent] = useState<{ key: string; session?: string } | null>(null);
  const selectedAgentKey = selection?.key;
  const setSelectedAgentKey = (key: string | null, session?: string) => {
    if (!key) return selectAgent(null);
    const matches = agents.filter(a => a.key === key);
    if (matches.length > 1 || (session && matches[0]?.sessionKey !== session)) {
      showToast("原会话已经变化，请重新核对");
      return;
    }
    selectAgent({ key, session: session ?? matches[0]?.sessionKey });
  };
  const [agentQuery, setAgentQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [showNewSession, setShowNewSession] = useState(false);
  const [pairModal, setPairModal] = useState<{ code: string; link: string; expiresAt: number } | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const toastTimer = useRef<number | null>(null);

  // Chat composer
  const [draft, setDraft] = useState("");
  const [image, selectImage] = useState<ImageQuote>();
  const composer = useRef<HTMLTextAreaElement>(null);
  const reference = (quote: ImageQuote) => {
    selectImage(quote);
    window.requestAnimationFrame(() => composer.current?.focus());
  };
  const [quoted, choose] = useState<{ item: AssistantItem; part?: ReplyQuote } | null>(null);
  const setQuote = (item: AssistantItem | null, part?: ReplyQuote) => choose(item ? { item, part } : null);
  const [sending, setSending] = useState(false);

  // Voice in chat (TTS playback + PTT voice note)
  const playerRef = useRef<PcmStreamPlayer | null>(null);
  const recorderRef = useRef<VoiceNoteRecorder | null>(null);
  const [speakingItemId, setSpeakingItemId] = useState<string | null>(null);
  const [recording, setRecording] = useState(false);
  const [recordLevel, setRecordLevel] = useState(0);
  const [transcribing, setTranscribing] = useState(false);

  // Live voice call
  const liveCallRef = useRef<WebLiveCall | null>(null);
  const [callSnap, setCallSnap] = useState<LiveCallSnapshot | null>(null);

  // Browser desktop notifications
  const [notifPerm, setNotifPerm] = useState<NotificationPermission>(() =>
    typeof Notification !== "undefined" ? Notification.permission : "denied",
  );

  const socketRef = useRef<RelaySocket | null>(null);
  const chatEndRef = useRef<HTMLDivElement | null>(null);
  const api = useMemo(() => (auth ? createRelayApi(auth) : null), [auth]);

  const presentReport = useCallback((item: AssistantItem) => {
    if (!item.notice || !document.hidden || typeof Notification === "undefined" || Notification.permission !== "granted") return;
    try {
      const n = new Notification(item.notice.title || "小爱小爱提醒", {
        body: item.notice.body || item.text, icon: "./icon.png",
      });
      n.onclick = () => {
        window.focus();
        setTab("activity");
        setFocus(item.supervisionId);
        n.close();
      };
      return () => { n.onclick = null; n.close(); };
    } catch { /* A blocked browser notification must not discard the authenticated chat. */ }
  }, []);
  const view = useWorkspace(api, presentReport);
  const { assistant, refresh: refreshAssistant } = view;
  const readableImage = image && canReadImage(image.source, assistant?.grants);
  const source = quoted && assistant?.items.find(i => i.id === quoted.item.id && i.text === quoted.item.text &&
    quoted.item.dialogue?.version === i.dialogue?.version && !i.dialogue?.excluded);
  const quote = source && quoted && assistant && (!quoted.part || currentReplyQuote(quoted.part, assistant.items))
    ? quoted.part ?? { author: assistant.settings?.name || "爱弥斯", text: source.text } : null;
  useEffect(() => { workbench?.badge(view.count); }, [workbench, view.count]);
  const lock = useRef(false);
  const execute = async (operation: () => Promise<unknown>) => {
    if (lock.current) return false;
    lock.current = true;
    try { await operation(); return true; }
    catch (e) { showToast((e as Error).message); return false; }
    finally { lock.current = false; refreshAssistant(); }
  };
  const showToast = useCallback((msg: string) => {
    setToast(msg);
    if (toastTimer.current !== null) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), 3200);
  }, []);

  useEffect(() => {
    if (workbench) return;
    document.documentElement.setAttribute("data-theme", theme);
    localStorage.setItem("xiaoaixiaoai.web.theme", theme);
  }, [theme]);

  const refreshProfileAndMemories = useCallback(
    async (q?: string) => {
      if (!api) return;
      try {
        const [p, m] = await Promise.all([api.getProfile(), api.getMemories(q)]);
        setProfile(p.profile ?? null);
        setPresets(Array.isArray(p.presets) ? p.presets : []);
        setMemories(Array.isArray(m.memories) ? m.memories : []);
      } catch {}
    },
    [api],
  );

  const refreshLedger = useCallback(async () => {
    if (!api) return;
    try {
      const data = await api.getLedger();
      setLedger(data);
    } catch {}
  }, [api]);

  // Ensure PCM player exists
  const getPlayer = useCallback(() => {
    if (!playerRef.current) playerRef.current = new PcmStreamPlayer();
    return playerRef.current;
  }, []);

  // Connect Relay WS & load initial state
  useEffect(() => {
    if (!auth || !api) return;
    let alive = true;
    if (workbench) {
      return workbench.subscribe(online => {
        setWsStatus(online ? "connected" : "disconnected");
        refreshAssistant(!online, online);
      });
    }
    void refreshProfileAndMemories();
    void refreshLedger();
    void api.warmupVoice();

    const handleFrame = (frame: ServerFrame) => {
      if (!alive) return;
      switch (frame.type) {
        case "snapshot":
          refreshAssistant();
          setDevices(frame.devices);
          setAgents(frame.agents.filter((a) => !a.isShell));
          break;
        case "device":
          refreshAssistant();
          setDevices((prev) => {
            const idx = prev.findIndex((d) => d.id === frame.device.id);
            if (idx >= 0) {
              const next = prev.slice();
              next[idx] = frame.device;
              return next;
            }
            return [...prev, frame.device];
          });
          break;
        case "device_removed":
          refreshAssistant(true);
          setDevices((prev) => prev.filter((d) => d.id !== frame.id));
          setAgents((prev) => prev.filter((a) => a.deviceId !== frame.id));
          break;
        case "agents":
          refreshAssistant();
          setAgents((prev) => {
            const others = prev.filter((a) => a.deviceId !== frame.deviceId);
            return [...others, ...frame.agents.filter((a) => !a.isShell)];
          });
          break;
        case "assistant_item":
          refreshAssistant(false, true, frame.item.role === "notice" && document.hidden ? frame.item.id : undefined);
          break;
        case "assistant_busy":
          refreshAssistant();
          setBusyLabel(frame.busy ? frame.label : undefined);
          break;
        case "assistant_reset":
          refreshAssistant(true);
          break;
        case "assistant_profile":
          setProfile(frame.profile);
          break;
        case "assistant_memories":
          void api
            .getMemories()
            .then((r) => alive && setMemories(Array.isArray(r.memories) ? r.memories : []))
            .catch(() => {});
          break;
        case "ledger_updated":
          void refreshLedger();
          break;
        case "assistant_speech": {
          const player = getPlayer();
          if (frame.phase === "start") {
            setSpeakingItemId(frame.itemId);
            player.start(frame.utteranceId, frame.sampleRate ?? 24_000, () => {
              setSpeakingItemId((cur) => (cur === frame.itemId ? null : cur));
            });
          } else if (frame.phase === "chunk" && frame.pcmBase64) {
            player.feedBytes(frame.utteranceId, base64ToBytes(frame.pcmBase64));
          } else if (frame.phase === "done") {
            player.finish(frame.utteranceId);
          } else if (frame.phase === "stop") {
            player.stop(frame.utteranceId);
            setSpeakingItemId((cur) => (cur === frame.itemId ? null : cur));
          }
          break;
        }
      }
    };

    const sock = new RelaySocket(auth, handleFrame, (st) => {
      if (!alive) return;
      setWsStatus(st);
      refreshAssistant(true, st === "connected");
      if (st === "unauthorized") {
        showToast("登录凭证已失效，请重新配对");
        saveAuth(null);
        setAuth(null);
      }
    });
    socketRef.current = sock;
    sock.start();

    return () => {
      alive = false;
      sock.stop();
      socketRef.current = null;
      playerRef.current?.stop();
      liveCallRef.current?.hangup();
      recorderRef.current?.cancel();
    };
  }, [auth, workbench, api, refreshAssistant, refreshProfileAndMemories, refreshLedger, getPlayer, showToast]);

  // A full history page still advances when a new report replaces its oldest row.
  const itemCount = assistant?.items.length ?? 0;
  const latestItemId = assistant?.items.at(-1)?.id;
  useEffect(() => {
    const end = chatEndRef.current;
    if (!end || !itemCount) return;
    const target = Array.from(end.parentElement!.querySelectorAll<HTMLElement>("[data-card]")).find(el => el.dataset.card === jump);
    if (target) { target.scrollIntoView({ block: "center" }); setJump(undefined); }
    else if (!workbench || end.offsetParent) end.parentElement!.scrollTop = end.parentElement!.scrollHeight;
  }, [itemCount, latestItemId, tab, assistant?.busy]);

  const hosts = useMemo(() => devices.filter((d) => d.kind === "host"), [devices]);
  const deviceById = useMemo(() => new Map(devices.map((d) => [d.id, d])), [devices]);

  const filteredAgents = useMemo(() => {
    const q = agentQuery.trim().toLowerCase();
    return agents
      .filter((a) => {
        const st = effectiveAgentStatus(a);
        if (statusFilter !== "all" && st !== statusFilter) return false;
        if (!q) return true;
        const dev = deviceById.get(a.deviceId)?.name ?? "";
        return (
          (a.title ?? "").toLowerCase().includes(q) ||
          (a.name ?? "").toLowerCase().includes(q) ||
          a.harness.toLowerCase().includes(q) ||
          (a.cwd ?? "").toLowerCase().includes(q) ||
          dev.toLowerCase().includes(q)
        );
      })
      .sort((a, b) => {
        const sa = STATUS_ORDER[effectiveAgentStatus(a)] ?? 9;
        const sb = STATUS_ORDER[effectiveAgentStatus(b)] ?? 9;
        if (sa !== sb) return sa - sb;
        return b.updatedAt - a.updatedAt;
      });
  }, [agents, agentQuery, statusFilter, deviceById]);

  const statusCounts = useMemo(() => {
    const c = { all: agents.length, blocked: 0, working: 0, done: 0, idle: 0 };
    for (const a of agents) {
      const s = effectiveAgentStatus(a);
      if (s === "blocked" || s === "working" || s === "done" || s === "idle") c[s]++;
    }
    return c;
  }, [agents]);

  const selectedAgent = useMemo(
    () => (selectedAgentKey ? agents.find((a) => a.key === selectedAgentKey && (!selection?.session || a.sessionKey === selection.session)) ?? null : null),
    [agents, selectedAgentKey, selection],
  );

  const assistantName = profile?.name || assistant?.settings?.name || "爱弥斯";
  const replyMode = assistant?.settings?.replyMode ?? "text";

  const handleSendChat = async () => {
    if (!api || !assistant || sending) return;
    const raw = draft.trim();
    if (!raw) return;
    if (!workbench) getPlayer().unlock();
    if (quoted && !quote) { setQuote(null); showToast("引用已更新，请重新选择"); return; }
    if (image && !readableImage) return showToast("图片授权已变化，请重新选图或移除引用");
    const text = formatQuotedMessage(quote, raw);
    setSending(true);
    setDraft("");
    setQuote(null);
    try {
      await api.sendMessage(text, image?.source);
      selectImage(current => current === image ? undefined : current);
      refreshAssistant();
    } catch (err) {
      setDraft(raw);
      choose(quoted);
      showToast(`发送失败：${(err as Error).message}`);
    } finally {
      setSending(false);
    }
  };

  const handleToggleVoiceNote = async () => {
    if (!api || transcribing) return;
    getPlayer().unlock();
    if (!recording) {
      try {
        if (!recorderRef.current) recorderRef.current = new VoiceNoteRecorder();
        await recorderRef.current.start((lvl) => setRecordLevel(lvl));
        setRecording(true);
      } catch (err) {
        showToast((err as Error).message);
      }
      return;
    }
    // Stop and send
    setRecording(false);
    setRecordLevel(0);
    const rec = recorderRef.current?.stop();
    if (!rec || rec.durationMs < 350) {
      showToast("录音时间太短，已取消");
      return;
    }
    setTranscribing(true);
    try {
      const res = await api.sendVoiceNote(rec.audioBase64, rec.sampleRate);
      if (!res.text) showToast("没有识别到语音内容");
    } catch (err) {
      showToast(`语音发送失败：${(err as Error).message}`);
    } finally {
      setTranscribing(false);
    }
  };

  const handleCancelVoiceNote = () => {
    recorderRef.current?.cancel();
    setRecording(false);
    setRecordLevel(0);
  };

  const handleSpeakItem = async (item: AssistantItem) => {
    if (!api) return;
    const player = getPlayer();
    player.unlock();
    if (speakingItemId === item.id) {
      player.stop();
      setSpeakingItemId(null);
      void api.stopSpeak();
      return;
    }
    try {
      await api.speakItem(item.id);
    } catch (err) {
      showToast(`朗读失败：${(err as Error).message}`);
    }
  };

  const handleStartCall = async () => {
    if (!auth || !api) return;
    if (callSnap && callSnap.status !== "ended") return;
    playerRef.current?.stop();
    setSpeakingItemId(null);
    void api.stopSpeak();
    const call = new WebLiveCall((snap) => {
      setCallSnap(snap);
      if (snap.status === "ended") {
        window.setTimeout(() => {
          setCallSnap((cur) => (cur?.status === "ended" ? null : cur));
        }, 1600);
      }
    });
    liveCallRef.current = call;
    try {
      await call.start(auth.server, auth.token);
    } catch (err) {
      setCallSnap(null);
      showToast((err as Error).message);
    }
  };

  const handleMintPairCode = async () => {
    if (!api) return;
    try {
      const res = await api.mintPairCode("viewer");
      setPairModal(res);
    } catch (err) {
      showToast(`生成配对码失败：${(err as Error).message}`);
    }
  };

  const handleRequestNotif = async () => {
    if (typeof Notification === "undefined") {
      showToast("当前浏览器不支持桌面通知");
      return;
    }
    const perm = await Notification.requestPermission();
    setNotifPerm(perm);
    showToast(perm === "granted" ? "已开启桌面提醒通知" : "未授予通知权限");
  };

  const handleLogout = () => {
    socketRef.current?.stop();
    liveCallRef.current?.hangup();
    playerRef.current?.stop();
    saveAuth(null);
    setAuth(null);
    setDevices([]);
    setAgents([]);
    refreshAssistant(true, false);
    setQuote(null);
    selectImage(undefined);
    setDraft("");
    setProfile(null); setLedger(null); setMemories([]); setAgents([]); setDevices([]); setTab("console");
    setSelectedAgentKey(null);
  };

  if (!auth || !api) {
    return (
      <LoginView
        onAuthed={(next) => {
          saveAuth(next);
          setAuth(next);
        }}
      />
    );
  }

  return (
    <div className={workbench ? "app-shell embedded" : "app-shell"} data-release={__RELEASE__}>
      {/* Topbar */}
      <header className="topbar">
        <div className="brand-group">
          <img src={avatar} alt={assistantName} className="brand-avatar" />
          <span className="brand-title">{assistantName}</span>
          <small>v{__RELEASE__}</small>
          <span className={`conn-pill ${wsStatus === "connected" ? "ok" : wsStatus === "disconnected" ? "err" : ""}`}>
            <span className="dot" />
            {wsStatus === "connected" ? "已连接" : wsStatus === "connecting" ? "连接中" : "已断开"}
          </span>
        </div>

        <nav className="nav-tabs" aria-label="主导航">
          <button type="button" className={`nav-tab ${tab === "console" ? "active" : ""}`} onClick={() => setTab("console")}>
            <LayoutDashboard size={15} /> 聊天
          </button>
          <button type="button" className={tab === "activity" ? "nav-tab active" : "nav-tab"} onClick={() => { setFocus(undefined); setTab("activity"); }}>
            工作动态{view.count > 0 && <b>{view.count}</b>}
          </button>
          <button type="button" className={tab === "agenda" ? "nav-tab active" : "nav-tab"} onClick={() => { setFocus(undefined); setTab("agenda"); }}>生活事务</button>
          {!workbench && <>
          <button type="button" className={`nav-tab ${tab === "ledger" ? "active" : ""}`} onClick={() => { setTab("ledger"); void refreshLedger(); }}>
            <Wallet size={15} /> 微信账单
          </button>
          <button type="button" className={`nav-tab ${tab === "memory" ? "active" : ""}`} onClick={() => { setTab("memory"); void refreshProfileAndMemories(); }}>
            <BookHeart size={15} /> 记忆与人设
          </button>
          </>}
        </nav>

        {!workbench && <div className="topbar-actions">
          <button
            type="button"
            className="icon-btn primary"
            onClick={() => void handleStartCall()}
            disabled={Boolean(callSnap && callSnap.status !== "ended")}
            title={assistant?.voice ? "发起实时语音通话" : "中转站未配置实时语音时可能无法接通"}
          >
            <Phone size={14} /> 语音通话
          </button>
          <button
            type="button"
            className={`icon-btn ${notifPerm === "granted" ? "active" : ""}`}
            onClick={() => void handleRequestNotif()}
            title={notifPerm === "granted" ? "桌面通知已开启" : "开启后台桌面通知"}
          >
            {notifPerm === "granted" ? <Bell size={14} /> : <BellOff size={14} />}
          </button>
          <button type="button" className="icon-btn" onClick={() => void handleMintPairCode()} title="生成新设备配对码">
            <QrCode size={14} />
          </button>
          <button
            type="button"
            className="icon-btn"
            onClick={() => setTheme((t) => (t === "light" ? "dark" : "light"))}
            title="切换浅色/深色主题"
          >
            {theme === "light" ? <Moon size={14} /> : <Sun size={14} />}
          </button>
          <button type="button" className="icon-btn" onClick={handleLogout} title="退出当前桌面端登录">
            <LogOut size={14} />
          </button>
        </div>}
      </header>
      {assistant?.release && assistant.release !== __RELEASE__ &&
        <div className="sync-error">新版本 v{assistant.release} 已上线，保存好草稿后可刷新。
          <button onClick={() => location.reload()}>刷新</button></div>}
      {view.error && <div className="sync-error" role="alert">{view.error}　<button onClick={() => refreshAssistant(true)}>重试</button></div>}

      {/* Main Content */}
      <ViewErrorBoundary resetKey={tab} onBack={() => setTab("console")}>
      {tab === "activity" && <ActivityCenter view={view} api={api} execute={execute} focus={focus}
        session={s => !workbench && s.session && agents.filter(a => a.key === s.agent && a.sessionKey === s.session).length === 1
          ? () => { setSelectedAgentKey(s.agent!, s.session); setTab("console"); } : undefined}
        agenda={id => { setFocus(id); setTab("agenda"); }}
        talk={item => {
          setQuote(item && !item.action ? item : null);
          setJump(item?.action ? item.id : undefined);
          setTab("console");
        }} />}
      {tab === "agenda" && <Daybook view={view} selected={focus} manage={cmd => execute(() => api.manage(cmd))} />}
      {tab === "console" && (
        <div className="workspace">
          {/* Left Sidebar: Devices + Agents */}
          {!workbench && <aside className={side ? "sidebar shown" : "sidebar"}>
            <button className="mini-btn side-switch" onClick={() => setSide(false)}>返回聊天</button>
            <div className="sidebar-section">
              <div className="section-head">
                <span>电脑主机 ({hosts.filter((h) => h.online).length}/{hosts.length})</span>
                <button type="button" className="mini-btn" onClick={() => setShowNewSession(true)}>
                  <Plus size={12} /> 新建
                </button>
              </div>
              <div className="device-chips">
                {hosts.length === 0 && <span style={{ fontSize: 12, color: "var(--faint)" }}>暂无已配对主机</span>}
                {hosts.map((h) => (
                  <span key={h.id} className={`device-chip ${h.online ? "online" : ""}`} title={`${h.name} (${h.platform ?? ""})`}>
                    <span className="dot" />
                    {h.name}
                  </span>
                ))}
              </div>
            </div>

            <div className="sidebar-section">
              <input
                className="search-input"
                value={agentQuery}
                onChange={(e) => setAgentQuery(e.target.value)}
                placeholder="搜索会话 / 项目 / 工具…"
              />
              <div className="filter-row">
                {(
                  [
                    ["all", `全部 ${statusCounts.all}`],
                    ["blocked", `需要你 ${statusCounts.blocked}`],
                    ["working", `工作中 ${statusCounts.working}`],
                    ["done", `已完成 ${statusCounts.done}`],
                    ["idle", `空闲 ${statusCounts.idle}`],
                  ] as const
                ).map(([k, label]) => (
                  <button
                    key={k}
                    type="button"
                    className={`chip-btn ${statusFilter === k ? "active" : ""}`}
                    onClick={() => setStatusFilter(k)}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            <div className="agent-list">
              {filteredAgents.length === 0 && (
                <div style={{ textAlign: "center", color: "var(--faint)", fontSize: 12.5, padding: "24px 8px" }}>
                  没有匹配的 Agent 会话
                </div>
              )}
              {filteredAgents.map((a) => {
                const eff = effectiveAgentStatus(a);
                const devName = deviceById.get(a.deviceId)?.name ?? a.deviceId;
                return (
                  <button
                    key={a.key}
                    type="button"
                    className={`agent-card ${selectedAgent?.key === a.key ? "selected" : ""}`}
                    onClick={() => { setSide(false); setSelectedAgentKey(selectedAgent?.key === a.key ? null : a.key); }}
                  >
                    <div className="agent-card-top">
                      <span className="agent-title">{a.title || a.name || a.localId}</span>
                      <span className={`status-pill status-${eff}`}>{STATUS_LABEL[eff]}</span>
                    </div>
                    <div className="agent-meta">
                      <span className="tag">{devName}</span>
                      <span className="tag">{a.harness}</span>
                      {a.subagentsWorking ? <span className="tag">子任务 {a.subagentsWorking}</span> : null}
                      <span style={{ marginLeft: "auto" }}>{fmtRel(a.updatedAt)}</span>
                    </div>
                    {(a.statusNote || a.preview) && (
                      <div style={{ fontSize: 12, color: a.statusNote ? "var(--error)" : "var(--muted)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                        {a.statusNote || a.preview}
                      </div>
                    )}
                  </button>
                );
              })}
            </div>
          </aside>}

          {/* Center Chat + Right Inspector */}
          <div className="main-split">
            <section className="chat-pane">
              <div className="pane-header">
                <div className="pane-title">
                  {!workbench && <button className="mini-btn side-switch" onClick={() => setSide(true)}>原会话</button>}
                  <span>与{assistantName}对话</span>
                  {assistant?.busy ? (
                    <span className="conn-pill ok">
                      <Loader2 size={12} /> {busyLabel || "思考中…"}
                    </span>
                  ) : assistant?.model ? (
                    <span className="tag">{assistant.model}</span>
                  ) : null}
                </div>
                <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  {!workbench && <>
                  <button
                    type="button"
                    className={`icon-btn ${replyMode === "voice" ? "active" : ""}`}
                    onClick={() => {
                      getPlayer().unlock();
                      void api
                        .updateSettings({ replyMode: replyMode === "voice" ? "text" : "voice" })
                        .then(() => {
                          showToast(replyMode === "voice" ? "已切换为纯文字回复" : "已开启双轨语音+文字回复");
                          void refreshAssistant();
                        })
                        .catch((e) => showToast((e as Error).message));
                    }}
                    title="切换爱弥斯回复是否自动朗读"
                  >
                    {replyMode === "voice" ? <Volume2 size={14} /> : <VolumeX size={14} />}
                    {replyMode === "voice" ? "语音+文字" : "纯文字"}
                  </button>
                  <span className="icon-btn active" title="已配对的会话自动可用。明确委托时可直发，拟稿和敏感操作留给你核对。">
                    <ShieldCheck size={14} /> 原会话投递
                  </span>
                  </>}
                  <button
                    type="button"
                    className="icon-btn"
                    onClick={() => {
                      if (!window.confirm("确定开启新对话并清空当前聊天窗口吗？（长期记忆会保留）")) return;
                      void api.clearThread().then(() => {
                        selectImage(undefined);
                        showToast("已开启新对话");
                        void refreshAssistant();
                      });
                    }}
                    title="清空当前对话线程"
                  >
                    <Trash2 size={14} />
                  </button>
                </div>
              </div>

              <Companion view={view} name={assistantName} speaking={!!speakingItemId} recording={recording} inCall={!!callSnap}
                open={() => { setFocus(undefined); setTab("activity"); }} />
              <div className="messages-scroll">
                <ChatHistory auth={auth} api={api} view={view} workbench={!!workbench}
                  assistantName={assistantName} speakingItemId={speakingItemId} handleSpeakItem={handleSpeakItem}
                  setQuote={setQuote} onImage={reference} showToast={showToast} setSelectedAgentKey={setSelectedAgentKey} execute={execute}
                  showWatch={id => { setFocus(id); setTab("activity"); }} />
                <div ref={chatEndRef} />
              </div>

              {/* Composer */}
              <div className="composer-wrap">
                {image && <div className="quote-bar">
                  <span className="artwork-name">{readableImage
                    ? "引用第 " + image.number + " 张 · " + image.name : "暂时无法核对图片，请重新选择"}</span>
                  <button type="button" className="mini-btn" aria-label="移除图片引用" onClick={() => selectImage(undefined)}>
                    <X size={12} />
                  </button>
                </div>}
                {quote && (
                  <div className="quote-bar">
                    <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      引用：{quote.text.slice(0, 120)}
                    </span>
                    <button type="button" className="mini-btn" onClick={() => setQuote(null)}>
                      <X size={12} />
                    </button>
                  </div>
                )}

                {recording ? (
                  <div className="composer-box" style={{ justifyContent: "space-between", alignItems: "center", padding: "10px 14px", borderColor: "var(--primary-strong)" }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                      <span className="conn-pill err">
                        <span className="dot" /> 正在录音…
                      </span>
                      <div className="level-meter">
                        {[0.4, 0.75, 1, 0.8, 0.5].map((w, i) => (
                          <div key={i} className="level-bar" style={{ height: `${Math.max(4, Math.min(16, Math.round(recordLevel * 16 * w + 4)))}px` }} />
                        ))}
                      </div>
                    </div>
                    <div style={{ display: "flex", gap: 8 }}>
                      <button type="button" className="icon-btn" onClick={handleCancelVoiceNote}>
                        取消
                      </button>
                      <button type="button" className="icon-btn primary" onClick={() => void handleToggleVoiceNote()}>
                        <Send size={14} /> 发送语音
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="composer-box">
                    {assistant?.activeQuestion && <button className="mini-btn" onClick={() => void execute(() => api.interrupt(assistant.activeQuestion!))}>停止</button>}
                    {!workbench && !image && <button
                      type="button"
                      className="icon-btn"
                      disabled={transcribing}
                      onClick={() => void handleToggleVoiceNote()}
                      title="点击开始录音，再点一次发送给爱弥斯"
                    >
                      {transcribing ? <Loader2 size={15} /> : <Mic size={15} />}
                    </button>}
                    <textarea ref={composer}
                      className="composer-textarea"
                      rows={1}
                      value={draft}
                      onChange={(e) => setDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                          e.preventDefault();
                          void handleSendChat();
                        }
                      }}
                      placeholder={`和${assistantName}说说吧…`} aria-label="消息"
                    />
                    <button
                      type="button"
                      className="icon-btn primary"
                      aria-label="发送" disabled={sending || !draft.trim() || !assistant}
                      onClick={() => void handleSendChat()}
                    >
                      {sending ? <Loader2 size={15} /> : <Send size={15} />}
                    </button>
                  </div>
                )}
              </div>
            </section>

            {/* Right Split Pane: Agent Inspector */}
            {selectedAgent && (
              <AgentInspector
                key={JSON.stringify([selectedAgent.key, selectedAgent.sessionKey])}
                auth={auth} grants={assistant?.grants}
                onImage={pic => {
                  if (window.matchMedia("(max-width: 960px)").matches) setSelectedAgentKey(null);
                  reference(pic);
                }}
                agent={selectedAgent}
                device={deviceById.get(selectedAgent.deviceId)}
                socket={socketRef.current}
                onClose={() => setSelectedAgentKey(null)}
                onToast={showToast}
              />
            )}
          </div>
        </div>
      )}

      {tab === "ledger" && (
        <LedgerView
          ledger={ledger}
          onRefresh={refreshLedger}
          onUpdateConfig={async (patch) => {
            const next = await api.updateLedgerConfig(patch);
            setLedger(next);
          }}
          onAddFixed={async (input) => {
            const next = await api.addLedgerFixed(input);
            setLedger(next);
          }}
          onToggleFixed={async (id, paid) => {
            const next = await api.updateLedgerFixed(id, { paid });
            setLedger(next);
          }}
          onDeleteFixed={async (id) => {
            const next = await api.deleteLedgerFixed(id);
            setLedger(next);
          }}
          onAddTx={async (input) => {
            const res = await api.addLedgerTx(input);
            setLedger(res.state);
          }}
          onDeleteTx={async (id) => {
            const next = await api.deleteLedgerTx(id);
            setLedger(next);
          }}
          onToast={showToast}
        />
      )}

      {tab === "memory" && (
        <MemoryProfileView
          profile={profile}
          presets={presets}
          memories={memories}
          onRefreshMemories={async (q) => {
            const res = await api.getMemories(q);
            setMemories(Array.isArray(res.memories) ? res.memories : []);
          }}
          onAddMemory={async (input) => {
            await api.addMemory(input);
            const res = await api.getMemories();
            setMemories(Array.isArray(res.memories) ? res.memories : []);
          }}
          onDeleteMemory={async (id, previous) => {
            await api.deleteMemory(id, previous);
            const res = await api.getMemories();
            setMemories(Array.isArray(res.memories) ? res.memories : []);
          }}
          onExportMemories={async () => (await api.exportMemories()).markdown}
          onSaveProfile={async (patch) => {
            const res = await api.updateProfile(patch);
            setProfile(res.profile ?? null);
            setPresets(Array.isArray(res.presets) ? res.presets : []);
          }}
          onToast={showToast}
        />
      )}
      </ViewErrorBoundary>

      {/* Floating Live Call Overlay */}
      {callSnap && (
        <CallOverlay
          name={assistantName}
          snapshot={callSnap}
          onToggleMute={() => liveCallRef.current?.setMuted(!callSnap.muted)}
          onSwitchMic={(deviceId) => {
            void liveCallRef.current?.switchMic(deviceId).catch((err) => showToast(`切换麦克风失败：${(err as Error).message}`));
          }}
          onResumeAudio={() => void liveCallRef.current?.resumeAudio()}
          onHangup={() => liveCallRef.current?.hangup()}
        />
      )}

      {/* New Session Modal */}
      {showNewSession && (
        <NewSessionModal
          hosts={hosts}
          socket={socketRef.current}
          onClose={() => setShowNewSession(false)}
          onCreated={(agentKey) => setSelectedAgentKey(agentKey)}
          onToast={showToast}
        />
      )}

      {/* Pair Code Modal */}
      {pairModal && (
        <div className="modal-backdrop" onClick={() => setPairModal(null)}>
          <div className="modal-panel" onClick={(e) => e.stopPropagation()}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 12 }}>
              <h3 style={{ margin: 0, fontSize: 16 }}>新设备配对码</h3>
              <button type="button" className="icon-btn" onClick={() => setPairModal(null)}>
                <X size={14} />
              </button>
            </div>
            <div style={{ fontSize: 28, fontWeight: 800, letterSpacing: 2, textAlign: "center", padding: "14px 0", color: "var(--accent-text)" }}>
              {pairModal.code}
            </div>
            <div style={{ fontSize: 12, color: "var(--muted)", wordBreak: "break-all", padding: "8px 10px", borderRadius: 10, background: "var(--surface-2)", marginBottom: 12 }}>
              {pairModal.link}
            </div>
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
              <button
                type="button"
                className="icon-btn primary"
                onClick={() => void navigator.clipboard.writeText(pairModal.link).then(() => showToast("已复制配对链接"))}
              >
                <Copy size={14} /> 复制配对链接
              </button>
            </div>
          </div>
        </div>
      )}

      {toast && <div className="toast">{toast}</div>}
    </div>
  );
}

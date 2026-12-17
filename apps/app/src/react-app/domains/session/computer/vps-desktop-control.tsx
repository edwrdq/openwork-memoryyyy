import { useEffect, useMemo, useRef, useState, type FormEvent } from "react"
import { Loader2, Lock, Monitor } from "lucide-react"
import { connectRemoteDesktopViewer, type RemoteDesktopHostAdapter } from "@openwork/remote-desktop"
import { OpenworkServerError, type OpenworkServerClient } from "@/app/lib/openwork-server"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"

type Status = Awaited<ReturnType<OpenworkServerClient["vpsDesktopStatus"]>>
type Action = "takeover" | "resume" | "stop"

const actionLabel: Record<Action, string> = { takeover: "Take over", resume: "Give back", stop: "Stop" }
const message = (cause: unknown) => cause instanceof Error ? cause.message : "The virtual desktop did not respond."

export function VpsDesktopControl({ client }: { client: OpenworkServerClient }) {
  const [available, setAvailable] = useState(false)
  const [open, setOpen] = useState(false)
  const [unlocked, setUnlocked] = useState(false)
  const [status, setStatus] = useState<Status | null>(null)
  const [password, setPassword] = useState("")
  const [error, setError] = useState("")
  const [busy, setBusy] = useState<Action | "unlock" | null>(null)
  const [inControl, setInControl] = useState(false)
  const [paused, setPaused] = useState(false)
  const [connected, setConnected] = useState(false)
  const [revision, setRevision] = useState(0)
  const [target, setTarget] = useState<HTMLDivElement | null>(null)
  const inControlRef = useRef(false)
  inControlRef.current = inControl

  useEffect(() => {
    let cancelled = false
    void client.vpsDesktopStatus().then((next) => {
      if (!cancelled) setAvailable(next.available === true)
    }).catch(() => {
      if (!cancelled) setAvailable(false)
    })
    return () => { cancelled = true }
  }, [client])

  useEffect(() => {
    if (!open) return
    let cancelled = false
    const refresh = async () => {
      try {
        const next = await client.vpsDesktopStatus()
        if (cancelled) return
        setStatus(next)
        setUnlocked(next.unlocked)
        setPaused(next.paused)
        if (next.unlocked && !next.paused && inControlRef.current) setInControl(false)
      } catch (cause) {
        if (cancelled) return
        if (cause instanceof OpenworkServerError && cause.status === 404) {
          setAvailable(false)
          setOpen(false)
        } else {
          setError(message(cause))
        }
      }
    }
    void refresh()
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void refresh()
    }, 1_500)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [client, open])

  const adapter = useMemo<RemoteDesktopHostAdapter>(() => ({
    scopeKey: `vps-desktop:${client.baseUrl}`,
    organizationId: "vps",
    principalId: "owner",
    chatKey: "virtual-desktop",
    views: ["computer"],
    assistantName: "Agent",
    requestViewer: async ({ view, control, signal }) => {
      void view
      try {
        const ticket = await client.vpsDesktopViewer({ origin: window.location.origin, control })
        const url = new URL(ticket.path, client.baseUrl || window.location.origin)
        url.protocol = url.protocol === "https:" ? "wss:" : "ws:"
        return { ok: true, data: { state: "connected", url: url.toString(), expiresAt: ticket.expiresAt, paused: ticket.paused } }
      } catch (cause) {
        if (cause instanceof OpenworkServerError) {
          return { ok: false, status: cause.status, error: cause.code, message: cause.message }
        }
        return { ok: false, status: 0, error: "viewer_unavailable", message: message(cause) }
      }
    },
    performAction: async (action) => {
      try {
        if (action === "continue" || action === "resume") await client.vpsDesktopInteract("resume")
        else if (action === "pause") await client.vpsDesktopInteract("takeover")
        return { ok: true }
      } catch (cause) {
        return { ok: false, error: "action_failed", message: message(cause) }
      }
    },
  }), [client])

  useEffect(() => {
    if (!open || !unlocked || !status?.ready || !target) return
    setConnected(false)
    const disconnect = connectRemoteDesktopViewer(target, adapter, { view: "computer", control: inControl }, {
      paused: () => setPaused(true),
      agentPaused: (next) => setPaused(next),
      connected: () => {
        setConnected(true)
        setError("")
      },
      reconnecting: () => setConnected(false),
      starting: () => setConnected(false),
      failed: (reason, denied) => {
        setConnected(false)
        setError(reason)
        if (denied) setUnlocked(false)
      },
    })
    return () => {
      disconnect()
      setConnected(false)
    }
  }, [open, unlocked, status?.ready, inControl, revision, adapter, target])

  async function unlock(event: FormEvent) {
    event.preventDefault()
    if (!password || busy) return
    setBusy("unlock")
    setError("")
    try {
      await client.vpsDesktopUnlock(password)
      setPassword("")
      setUnlocked(true)
      const next = await client.vpsDesktopStatus()
      setStatus(next)
      setPaused(next.paused)
      setRevision((value) => value + 1)
    } catch (cause) {
      setPassword("")
      setError(message(cause))
    } finally {
      setBusy(null)
    }
  }

  async function act(action: Action) {
    if (busy) return
    setBusy(action)
    setError("")
    setConnected(false)
    try {
      const result = await client.vpsDesktopInteract(action)
      setStatus((current) => current ? { ...current, ready: result.ready, paused: result.paused, busy: result.busy, sessionId: result.sessionId } : current)
      setPaused(result.paused)
      if (action === "takeover") setInControl(true)
      if (action === "resume") setInControl(false)
      setRevision((value) => value + 1)
    } catch (cause) {
      setError(message(cause))
    } finally {
      setBusy(null)
    }
  }

  if (!available) return null
  const canAct = unlocked && status?.ready === true && busy === null
  const statusText = !unlocked
    ? "Password required"
    : !status?.ready
      ? "Desktop not running"
      : inControl
        ? "You have control"
        : paused
          ? "Agent paused"
          : connected
            ? status.busy ? "Agent working" : "Connected"
            : "Connecting"

  return <>
    <Tooltip>
      <TooltipTrigger render={<Button variant="ghost" size="icon-sm" aria-label="Virtual desktop" data-testid="session-vps-desktop" onClick={() => setOpen(true)}><Monitor size={16} /></Button>} />
      <TooltipContent>Virtual desktop</TooltipContent>
    </Tooltip>
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent className="flex max-h-[92dvh] w-[min(960px,95vw)] max-w-none flex-col gap-3 overflow-hidden sm:max-w-none" data-testid="vps-desktop-view">
        <DialogHeader><DialogTitle>Virtual desktop</DialogTitle></DialogHeader>
        {!unlocked ? (
          <form className="flex flex-col gap-3 py-2" onSubmit={(event) => void unlock(event)}>
            <p className="text-sm text-muted-foreground">Enter the virtual desktop password from setup. This is separate from your OpenWork sign-in.</p>
            <div className="flex items-center gap-2">
              <Lock size={16} className="shrink-0 text-muted-foreground" aria-hidden />
              <Input
                type="password"
                autoComplete="current-password"
                aria-label="Virtual desktop password"
                data-testid="vps-desktop-password"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                placeholder="Desktop password"
                maxLength={512}
                autoFocus
              />
              <Button type="submit" disabled={busy !== null || password.length === 0} data-testid="vps-desktop-unlock">
                {busy === "unlock" ? <Loader2 size={14} className="animate-spin" aria-hidden /> : null}
                Unlock
              </Button>
            </div>
          </form>
        ) : (
          <>
            <div className="flex items-center gap-2 text-xs text-muted-foreground">
              <span role="status" className="mr-auto" data-testid="vps-desktop-status">{statusText}</span>
              {status && !status.ready ? <span>Run: sudo openwork-vps desktop start</span> : null}
            </div>
            <div
              ref={setTarget}
              data-testid="vps-desktop-screen"
              className="relative aspect-[16/10] max-h-[68dvh] w-full shrink-0 overflow-hidden rounded-md border bg-black [&_canvas]:!h-full [&_canvas]:!w-full"
              aria-label="Virtual desktop live view"
            >
              {!status?.ready || !connected ? (
                <div className="absolute inset-0 flex items-center justify-center text-xs text-white/70">
                  {!status?.ready ? "The virtual desktop is not running." : "Connecting to the desktop..."}
                </div>
              ) : null}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button size="sm" variant={inControl ? "outline" : "default"} disabled={!canAct || inControl} aria-busy={busy === "takeover"} data-testid="vps-desktop-takeover" onClick={() => void act("takeover")}>
                {busy === "takeover" ? "Taking over..." : actionLabel.takeover}
              </Button>
              <Button size="sm" variant="outline" disabled={!canAct || (!paused && !inControl)} aria-busy={busy === "resume"} data-testid="vps-desktop-give-back" onClick={() => void act("resume")}>
                {busy === "resume" ? "Giving back..." : actionLabel.resume}
              </Button>
              <Button size="sm" variant="ghost" className="ml-auto text-red-11 hover:text-red-11" disabled={!canAct} aria-busy={busy === "stop"} data-testid="vps-desktop-stop" onClick={() => void act("stop")}>
                {busy === "stop" ? "Stopping..." : actionLabel.stop}
              </Button>
            </div>
            <p className="text-[11px] leading-relaxed text-muted-foreground">Take over pauses the agent and lets you use the desktop. Give back resumes the agent. Stop ends the current action.</p>
          </>
        )}
        {error ? <p role="alert" className="text-xs text-amber-11">{error}</p> : null}
      </DialogContent>
    </Dialog>
  </>
}

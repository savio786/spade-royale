import { t as tr } from '../lib/i18n';
import { useEffect, useRef, useState } from 'react';
import { Icon } from '../components/ui';
import { isMutedId, profile } from '../lib/profile';
import { net } from '../lib/net';
import { ChatPanel, type ChatLine } from './Table';
import { toast } from '../lib/toast';
import { sfx } from '../lib/sound';
import type { WhoRow } from '../../shared/protocol';
import { useTypingWindow } from '../lib/typing';

const fmtWhen = (t: number) => new Date(t).toLocaleString(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' });

/** The lobby chat room, reachable from the main menu: the same room (same lines, same rules) as the Online Lobby chat. Returns the CHAT button for the top bar and the banner + panel for the screen. */
export function useMenuChat(online: boolean) {
  const typingWin = useTypingWindow();
  const [open, setOpen] = useState(false);
  const [lines, setLines] = useState<ChatLine[]>([]);
  const [unread, setUnread] = useState(0);
  const [who, setWho] = useState<{ people: WhoRow[]; total: number } | null>(null);
  const shown = useRef(false);
  useEffect(() => { shown.current = open; if (open) setUnread(0); }, [open]);
  useEffect(() => {
    if (!online) return;
    const mineId = () => profile.get().id;
    const conv = (l: { id: number; pid: string; name: string; avatar: string; text: string }): ChatLine => ({ id: l.id, pid: l.pid, name: l.name, avatar: l.avatar, text: l.text, mine: l.pid === mineId() });
    const off = net.on((m) => {
      if (m.t === 'welcome') net.send({ t: 'gchatOpen' });
      if (m.t === 'gchatLog') setLines(m.lines.map(conv));
      if (m.t === 'gwhoList') setWho({ people: m.people, total: m.total });
      if (m.t === 'gchatLine') {
        setLines((old) => [...old.filter((x) => x.id !== m.line.id), conv(m.line)].slice(-60));
        if (m.line.pid !== mineId() && !shown.current && !isMutedId(profile.get(), m.line.pid)) setUnread((u) => u + 1);
      }
      if (m.t === 'error' && shown.current) toast(m.message);
    });
    net.send({ t: 'gchatOpen' });
    return () => { off(); net.send({ t: 'gchatClose' }); };
  }, [online]);
  useEffect(() => {
    if (!open || !online) return;
    net.send({ t: 'gwho' });
    const t = setInterval(() => net.send({ t: 'gwho' }), 10_000);
    return () => clearInterval(t);
  }, [open, online]);

  const button = online ? (
    <button className="round-ui ol-chat menu-chat" onClick={() => { sfx.click(); setOpen(true); }} aria-label={tr("Open lobby chat")}>
      <Icon name="chat" size={26} /><span className="ol-chat-word">{tr("CHAT")}</span>{unread > 0 && <span className="badge">{unread > 9 ? "9+" : unread}</span>}
    </button>
  ) : null;
  const banner = online && typingWin ? (
    <div className="typing-banner" role="status">💬 {typingWin.from > Date.now() ? tr("Free typing chat for everyone: {a} to {b}", { a: fmtWhen(typingWin.from), b: fmtWhen(typingWin.until) }) : tr("Typing chat is free for everyone until {b}", { b: fmtWhen(typingWin.until) })}</div>
  ) : null;
  const panel = open ? <ChatPanel view={null} me={-1} lines={lines} who={who} title={tr("Lobby chat")} onClose={() => setOpen(false)} onSend={(t) => net.send({ t: 'gchat', text: t })} /> : null;
  return { button, banner, panel };
}

import { useEffect } from 'react';
import { Modal } from '../components/ui';
import { poll, usePoll } from '../lib/poll';
import { sfx } from '../lib/sound';

/** "What should we build next?": tap a choice to vote; once you have voted (or the poll is over) the bars show how everyone voted. */
export function PollModal({ onClose }: { onClose: () => void }) {
  const s = usePoll();
  useEffect(() => { poll.load(); }, []);
  const p = s?.poll;
  const left = p ? Math.max(0, p.endsAt - Date.now()) : 0;
  const days = Math.ceil(left / 86400e3);
  return (
    <Modal title="YOUR VOTE" onClose={onClose}>
      {!p ? <p className="poll-note">Loading…</p> : (
        <div className="poll">
          <h3 className="poll-q">{p.question}</h3>
          <ul className="poll-opts">
            {p.options.map((o) => {
              const n = s?.counts?.[o.id] ?? 0, tot = s?.total ?? 0, pct = tot ? Math.round((n / tot) * 100) : 0;
              const show = !!s?.counts;
              return (
                <li key={o.id}>
                  <button type="button" className={`poll-opt ${s?.mine === o.id ? 'mine' : ''}`} disabled={show || s?.closed}
                    onClick={() => { sfx.click(); poll.vote(o.id); }}>
                    {show && <i style={{ width: `${pct}%` }} />}
                    <span className="poll-l">{o.label}{s?.mine === o.id ? ' ✓' : ''}</span>
                    {show && <b>{pct}%</b>}
                  </button>
                </li>
              );
            })}
          </ul>
          <p className="poll-note">
            {s?.closed ? `Voting is over. ${s.total ?? 0} votes.` : s?.mine ? `Thanks for voting! ${s.total ?? 0} votes so far. Closes in ${days} day${days === 1 ? '' : 's'}.` : `One vote each. Results show after you vote. Closes in ${days} day${days === 1 ? '' : 's'}.`}
          </p>
        </div>
      )}
    </Modal>
  );
}

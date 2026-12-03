'use client';

import { useEffect, useRef, useState } from 'react';
import DashboardPollDialog, { type DashboardPollBallot } from '@/components/DashboardPollDialog';
import { supabase } from '@/lib/supabase';

type Poll = DashboardPollBallot & { id: string; revision?: number };

const POLL_TOPIC = 'dashboard-polls';

export default function DashboardPoll() {
  const [poll, setPoll] = useState<Poll | null>(null);
  const skippedIds = useRef(new Set<string>());
  const refresh = useRef<(() => void) | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    const skipped = skippedIds.current;
    let timer: number | undefined;
    let reading = false;
    let readAgain = false;

    async function readPending() {
      timer = undefined;
      if (controller.signal.aborted || document.visibilityState !== 'visible') return;
      reading = true;
      try {
        const args = { p_skipped_poll_ids: [...skipped] };
        let { data, error } = await supabase.rpc('get_pending_dashboard_poll_with_revision', args).abortSignal(controller.signal);
        for (const name of ['get_pending_dashboard_poll_with_option_images', 'get_pending_dashboard_poll_with_image', 'get_pending_dashboard_poll']) {
          if (controller.signal.aborted || error?.code !== 'PGRST202') break;
          ({ data, error } = await supabase.rpc(name, args).abortSignal(controller.signal));
        }
        if (controller.signal.aborted || error || !Array.isArray(data)) return;
        const pending = (data[0] as Poll | undefined) ?? null;
        // A read started before a dismissal must not bring that poll back.
        setPoll((current) => {
          if ((pending && skipped.has(pending.id)) || (pending?.id === current?.id && pending?.revision === current?.revision)) return current;
          return pending;
        });
      } catch {
        // Leave any open poll intact on a transient connection error.
      } finally {
        reading = false;
        if (readAgain) {
          readAgain = false;
          scheduleRead();
        }
      }
    }

    function scheduleRead(delay = 120) {
      if (controller.signal.aborted || document.visibilityState !== 'visible') return;
      if (reading) {
        readAgain = true;
        return;
      }
      window.clearTimeout(timer);
      timer = window.setTimeout(() => void readPending(), delay);
    }

    const catchUp = () => scheduleRead();
    const onPageShow = (event: PageTransitionEvent) => { if (event.persisted) catchUp(); };
    refresh.current = catchUp;
    // Read after joining to avoid missing a commit during connect; fall back if the socket is slow.
    scheduleRead(1500);
    const channel = supabase.channel(POLL_TOPIC, { config: { private: true } })
      .on('broadcast', { event: 'polls_changed' }, catchUp)
      .subscribe((status) => { if (status === 'SUBSCRIBED') catchUp(); });
    document.addEventListener('visibilitychange', catchUp);
    window.addEventListener('online', catchUp);
    window.addEventListener('pageshow', onPageShow);

    return () => {
      controller.abort();
      refresh.current = null;
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', catchUp);
      window.removeEventListener('online', catchUp);
      window.removeEventListener('pageshow', onPageShow);
      void supabase.removeChannel(channel);
    };
  }, []);

  function dismiss(id: string, showNext = false) {
    skippedIds.current.add(id);
    setPoll((current) => current?.id === id ? null : current);
    if (showNext) refresh.current?.();
  }

  return poll && (
    <DashboardPollDialog
      key={`${poll.id}:${poll.revision ?? 0}`}
      ballot={poll}
      onDismiss={(showNext) => dismiss(poll.id, showNext)}
      onUpdate={() => refresh.current?.()}
      onInactive={() => {
        setPoll((current) => current?.id === poll.id ? null : current);
        refresh.current?.();
      }}
      onVote={async (optionIndex) => {
        const result = await supabase.rpc('submit_dashboard_poll_vote', {
          p_poll_id: poll.id,
          p_option_index: optionIndex,
          ...(poll.revision !== undefined && { p_revision: poll.revision }),
        });
        if (result.error) throw result.error;
        return result.data;
      }}
    />
  );
}

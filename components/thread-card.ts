// What the banner and the design tab read about their thread.
import { useCallback, useEffect, useRef, useState } from "react";
import { useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type { ThreadCard, rpcContract } from "../server";
import { set } from "../lib/rpc-input";
import { message, type Act } from "@/components/shared";

export const DESIGN_TAB = { id: "design", context: { kind: "thread" }, availability: "action" } as const;

// As on the list page.
const POLL_MS = 90_000;

/** `tab` also reads for a thread that has no banner. */
export function useThreadCard(threadId: string, projectId?: string, tab?: boolean) {
  const rpc = useRpc<typeof rpcContract>();
  const [read, setRead] = useState<{ threadId: string; data: ThreadCard | null; error: string | null } | null>(null);
  // Answers can arrive out of order; only the last one asked for counts.
  const asked = useRef(0);
  const refetch = useCallback(() => {
    const mine = ++asked.current;
    rpc.call("threadCard", set({ threadId, projectId, tab })).then(
      (data) => {
        if (mine === asked.current) setRead({ threadId, data, error: null });
      },
      (cause) => {
        if (mine !== asked.current) return;
        setRead((last) => ({ threadId, data: last?.threadId === threadId ? last.data : null, error: message(cause) }));
      },
    );
  }, [rpc, threadId, projectId, tab]);
  useEffect(() => {
    refetch();
    const timer = setInterval(refetch, POLL_MS);
    return () => clearInterval(timer);
  }, [refetch]);
  useRealtime("changed", refetch);

  // What went wrong with the last button pressed here.
  const [failure, setFailure] = useState<{ threadId: string; text: string } | null>(null);
  const act: Act = async (work) => {
    setFailure(null);
    try {
      await work();
      refetch();
      return true;
    } catch (cause) {
      setFailure({ threadId, text: message(cause) });
      return false;
    }
  };
  // Another thread's card is never shown.
  const current = read?.threadId === threadId ? read : null;
  const error = (failure?.threadId === threadId ? failure.text : null) ?? current?.error ?? null;
  return { data: current?.data ?? null, error, act };
}

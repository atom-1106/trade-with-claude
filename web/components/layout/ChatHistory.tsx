"use client";

import { useMemo } from "react";
import { Plus, Trash2, MessageSquare } from "lucide-react";
import { useChatStore } from "@/lib/store";
import { cn } from "@/lib/utils";

export function ChatHistory() {
  const {
    conversations,
    activeConversationId,
    searchQuery,
    setActiveConversation,
    createConversation,
    deleteConversation,
  } = useChatStore();

  const filtered = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return conversations;
    return conversations.filter((c) => c.title.toLowerCase().includes(q));
  }, [conversations, searchQuery]);

  return (
    <div className="flex flex-col h-full min-h-0">
      <div className="flex items-center justify-between px-3 py-2 border-b border-surface-800">
        <span className="text-xs font-semibold uppercase tracking-wide text-surface-400">
          Conversations
        </span>
        <button
          onClick={() => createConversation()}
          className="p-1 rounded hover:bg-surface-800 text-surface-300"
          title="New conversation"
          aria-label="New conversation"
        >
          <Plus className="w-4 h-4" aria-hidden="true" />
        </button>
      </div>

      <div className="flex-1 overflow-y-auto py-1">
        {filtered.length === 0 ? (
          <div className="px-3 py-6 text-center text-xs text-surface-500">
            No conversations yet
          </div>
        ) : (
          <ul className="space-y-0.5 px-1">
            {filtered.map((c) => (
              <li key={c.id}>
                <div
                  className={cn(
                    "group flex items-center gap-2 px-2 py-1.5 rounded-md text-sm cursor-pointer",
                    activeConversationId === c.id
                      ? "bg-surface-800 text-surface-100"
                      : "text-surface-300 hover:bg-surface-800/60"
                  )}
                  onClick={() => setActiveConversation(c.id)}
                >
                  <MessageSquare className="w-3.5 h-3.5 flex-shrink-0 opacity-70" aria-hidden="true" />
                  <span className="flex-1 truncate">{c.title}</span>
                  <button
                    onClick={(e) => {
                      e.stopPropagation();
                      deleteConversation(c.id);
                    }}
                    className="opacity-0 group-hover:opacity-100 p-0.5 rounded text-surface-400 hover:text-red-400"
                    title="Delete conversation"
                    aria-label="Delete conversation"
                  >
                    <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

"use client";

import { Plus, Search } from "lucide-react";
import { useChatStore } from "@/lib/store";

export function QuickActions() {
  const { createConversation, openSearch } = useChatStore();

  return (
    <div className="border-t border-surface-800 p-2 flex flex-col gap-1 flex-shrink-0">
      <button
        onClick={() => createConversation()}
        className="flex items-center gap-2 px-2 py-1.5 rounded-md text-xs font-medium text-surface-300 hover:bg-surface-800/60"
      >
        <Plus className="w-3.5 h-3.5" aria-hidden="true" />
        <span>New conversation</span>
      </button>
      <button
        onClick={() => openSearch()}
        className="flex items-center gap-2 px-2 py-1.5 rounded-md text-xs font-medium text-surface-300 hover:bg-surface-800/60"
      >
        <Search className="w-3.5 h-3.5" aria-hidden="true" />
        <span>Search</span>
      </button>
    </div>
  );
}

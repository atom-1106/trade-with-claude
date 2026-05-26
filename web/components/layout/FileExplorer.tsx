"use client";

import { FolderOpen } from "lucide-react";

export function FileExplorer() {
  return (
    <div className="flex flex-col items-center justify-center h-full text-surface-500 text-sm gap-2 px-4 text-center">
      <FolderOpen className="w-6 h-6 opacity-60" aria-hidden="true" />
      <span>File explorer coming soon</span>
    </div>
  );
}

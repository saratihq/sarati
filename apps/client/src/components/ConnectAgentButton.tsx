"use client";

import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Bot } from "lucide-react";
import * as api from "@/api/client";
import { BACK_FLAG, ConnectAgentDialog, RESUME_FLAG, takeKeptChoice } from "@/components/ConnectAgentDialog";
import { HEADER_PILL } from "@/components/HeaderLinks";
import { Tooltip } from "@/components/ui/term";
import type { AgentChoice } from "@/lib/mcpConnect";
import { takeResumeFlag } from "@/lib/resumeFlag";

interface Opened {
  choice?: AgentChoice;
  resumed: boolean;
}

/** The header's "Connect your AI assistant": a quiet pill that opens the dialog, and reopens it when a confirm-it's-you round trip comes back. */
export default function ConnectAgentButton() {
  const [opened, setOpened] = useState<Opened | null>(null);
  const [signInResource, setSignInResource] = useState<string | null>();
  const button = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    void api.agentSignInResource().then(setSignInResource);
  }, []);

  useEffect(() => {
    const resumed = takeResumeFlag(RESUME_FLAG);
    if (!resumed && !takeResumeFlag(BACK_FLAG)) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- read from this tab's address and storage, which the prerender has not got
    setOpened({ choice: takeKeptChoice(), resumed });
  }, []);

  return (
    <>
      <Tooltip content="Connect your AI assistant" side="bottom" bubbleClassName="min-[375px]:hidden">
        <button
          ref={button}
          type="button"
          aria-label="Connect your AI assistant"
          onClick={() => setOpened({ resumed: false })}
          className={`${HEADER_PILL} max-[375px]:w-7 max-[375px]:px-0`}
        >
          <Bot size={14} aria-hidden className="shrink-0" />
          <span className="max-sm:hidden">Connect your AI assistant</span>
          <span className="hidden min-[375px]:max-sm:inline">Connect</span>
        </button>
      </Tooltip>
      {opened &&
        // The header's backdrop blur would hold a fixed overlay inside it.
        createPortal(
          <ConnectAgentDialog
            open
            initialChoice={opened.choice}
            resumed={opened.resumed}
            onClose={() => setOpened(null)}
            returnFocusTo={() => button.current}
            signInResource={signInResource}
          />,
          document.body,
        )}
    </>
  );
}

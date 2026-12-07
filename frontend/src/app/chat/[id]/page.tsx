"use client";

import { use, useCallback, useEffect, useRef, useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useRouter, useSearchParams } from "next/navigation";
import ReactMarkdown from "react-markdown";
import { toast } from "sonner";
import {
  ArrowUpIcon,
  Bot,
  FileText,
  Loader2,
  Paperclip,
  User as UserIcon,
} from "lucide-react";

import { useAuth, useUser } from "@clerk/nextjs";
import { fetchApi } from "@/lib/api";
import { cn } from "@/lib/utils";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";

const BASE_URL = process.env.NEXT_PUBLIC_API_URL || "http://localhost:8000";

// ── Types ─────────────────────────────────────────────────────────────────────

interface Citation {
  page_number: string;
  source: string;
}

interface Message {
  id: number;
  role: string;
  content: string;
  citations: Citation[] | null;
}

interface ChatHistoryResponse {
  messages: Message[];
}

interface Document {
  id: number;
  file_name: string;
  status: string;
}

interface UploadResponse {
  message: string;
  doc_id: number;
  status: string;
}

// ── Typing animation speed (characters per frame at ~60fps) ──────────────────
// This controls how many characters are rendered per animation frame.
// 3 chars/frame × 60fps ≈ 180 chars/second — feels like fast, fluid typing.
const CHARS_PER_FRAME = 3;

// ── Component ─────────────────────────────────────────────────────────────────

export default function ChatPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);

  const { isSignedIn, isLoaded, getToken } = useAuth();
  const { user } = useUser();
  const router = useRouter();
  const searchParams = useSearchParams();
  const documentId = searchParams.get("documentId");

  const isNew = id === "new";
  const selectedDocumentId = documentId ? Number.parseInt(documentId, 10) : null;
  const conversationId = isNew ? null : Number.parseInt(id, 10);

  const [input, setInput] = useState("");
  const [file, setFile] = useState<File | null>(null);

  // ── Streaming state ───────────────────────────────────────────────────────
  //
  // How the typing animation works:
  //
  //   Network tokens arrive → pushed into `tokenBufferRef` (a plain string)
  //   requestAnimationFrame loop → reads CHARS_PER_FRAME chars from the buffer
  //   each frame → updates `displayedContent` (what the user sees)
  //   when buffer is empty AND stream is done → finalize message into RQ cache
  //
  // This decouples network timing from display timing.  Even if ALL tokens
  // arrive in one TCP packet, the user sees them typed out smoothly.

  const [displayedContent, setDisplayedContent] = useState("");
  const [isStreamActive, setIsStreamActive] = useState(false);

  // The full accumulated text from the network (may be ahead of displayedContent)
  const tokenBufferRef = useRef("");
  // How many chars of tokenBufferRef have been rendered so far
  const renderedCharsRef = useRef(0);
  // Whether the SSE stream has ended (done event received)
  const streamDoneRef = useRef(false);
  // Citations received with the done event
  const citationsRef = useRef<Citation[]>([]);
  // The conversation ID for the active stream
  const streamConvIdRef = useRef<number | null>(null);
  // requestAnimationFrame handle
  const rafRef = useRef<number | null>(null);

  const isStreaming = isStreamActive || displayedContent.length > 0;

  const pendingStreamConvId = useRef<number | null>(null);

  const messagesEndRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const queryClient = useQueryClient();

  // ── Auth guard ─────────────────────────────────────────────────────────────
  useEffect(() => {
    if (isLoaded && !isSignedIn) {
      router.push("/sign-in");
    }
  }, [isLoaded, isSignedIn, router]);

  // ── Documents query (only on /chat/new) ────────────────────────────────────
  const { data: documents = [], isLoading: isDocumentsLoading } = useQuery<Document[]>({
    queryKey: ["documents"],
    queryFn: async () => {
      const token = await getToken();
      return fetchApi("/documents/", { token: token || undefined });
    },
    enabled: !!isSignedIn && isNew,
    refetchInterval: isNew ? 3000 : false,
  });

  // ── Chat history query ─────────────────────────────────────────────────────
  const { data: chatHistory } = useQuery<ChatHistoryResponse>({
    queryKey: ["chat", conversationId],
    queryFn: async () => {
      const token = await getToken();
      return fetchApi(`/chats/${conversationId}`, { token: token || undefined });
    },
    enabled: !!conversationId && !!isSignedIn,
  });

  // ── Auto-scroll ────────────────────────────────────────────────────────────
  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [chatHistory?.messages, displayedContent]);

  // ── Textarea auto-resize ───────────────────────────────────────────────────
  useEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    textarea.style.height = "52px";
    const nextHeight = Math.min(Math.max(textarea.scrollHeight, 52), 160);
    textarea.style.height = `${nextHeight}px`;
  }, [input]);

  // ── Typing animation loop ─────────────────────────────────────────────────
  //
  // Runs via requestAnimationFrame.  Each frame it reads up to CHARS_PER_FRAME
  // characters from the token buffer and updates the displayed text.  This
  // creates a smooth typing effect regardless of network timing.
  //
  const startTypingAnimation = useCallback(() => {
    if (rafRef.current !== null) return; // already running

    const tick = () => {
      const fullText = tokenBufferRef.current;
      const currentPos = renderedCharsRef.current;
      const remaining = fullText.length - currentPos;

      if (remaining > 0) {
        // Render the next batch of characters
        const nextPos = Math.min(currentPos + CHARS_PER_FRAME, fullText.length);
        renderedCharsRef.current = nextPos;
        setDisplayedContent(fullText.slice(0, nextPos));
        rafRef.current = requestAnimationFrame(tick);
      } else if (streamDoneRef.current) {
        // Stream ended AND we've rendered everything — finalize
        rafRef.current = null;
        const convId = streamConvIdRef.current;
        const finalContent = tokenBufferRef.current;
        const citations = citationsRef.current;

        // Insert the completed message into the React Query cache
        if (convId) {
          queryClient.setQueryData<ChatHistoryResponse>(["chat", convId], (old) => {
            const newMsg: Message = {
              id: Date.now(),
              role: "ai",
              content: finalContent,
              citations: citations.length > 0 ? citations : null,
            };
            if (!old) return { messages: [newMsg] };
            return { ...old, messages: [...old.messages, newMsg] };
          });
        }

        // Clean up
        setDisplayedContent("");
        setIsStreamActive(false);
        tokenBufferRef.current = "";
        renderedCharsRef.current = 0;
        streamDoneRef.current = false;
        citationsRef.current = [];
        streamConvIdRef.current = null;
        queryClient.invalidateQueries({ queryKey: ["conversations"] });
      } else {
        // Buffer exhausted but stream hasn't ended — wait for more tokens
        // Use a short timeout instead of rAF to avoid burning CPU
        rafRef.current = window.setTimeout(() => {
          rafRef.current = null;
          startTypingAnimation();
        }, 50) as unknown as number;
      }
    };

    rafRef.current = requestAnimationFrame(tick);
  }, [queryClient]);

  // ── openStream: fetch-based SSE connection ─────────────────────────────────
  const openStream = useCallback(
    async (convId: number) => {
      // Reset state for new stream
      tokenBufferRef.current = "";
      renderedCharsRef.current = 0;
      streamDoneRef.current = false;
      citationsRef.current = [];
      streamConvIdRef.current = convId;
      setIsStreamActive(true);
      setDisplayedContent("\u200b"); // zero-width space → shows typing dots

      const token = await getToken();
      const url = `${BASE_URL}/chats/stream?conversation_id=${convId}`;

      let response: Response;
      try {
        response = await fetch(url, {
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: "text/event-stream",
          },
        });
      } catch {
        setIsStreamActive(false);
        setDisplayedContent("");
        toast.error("Could not connect to stream");
        return;
      }

      if (!response.ok || !response.body) {
        setIsStreamActive(false);
        setDisplayedContent("");
        toast.error("Stream connection failed");
        return;
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let sseBuffer = "";

      // Parse SSE events from raw text
      const processSSEBuffer = (raw: string): string => {
        const parts = raw.split("\n\n");
        const remaining = parts.pop() ?? "";

        for (const part of parts) {
          const lines = part.split("\n");
          let eventType = "token";
          let dataLine = "";

          for (const line of lines) {
            if (line.startsWith("event:")) eventType = line.slice(6).trim();
            else if (line.startsWith("data:")) dataLine = line.slice(5).trim();
          }

          if (!dataLine) continue;

          // Note: we use substring(5) instead of slice(5).trim() to preserve leading spaces if data is raw.
          // However, now the backend sends JSON for both token and done events.
          const payloadStr = dataLine;

          if (eventType === "token") {
            try {
              const parsed = JSON.parse(payloadStr);
              if (parsed.token) {
                tokenBufferRef.current += parsed.token;
              }
            } catch {
              // Fallback for raw text just in case
              tokenBufferRef.current += payloadStr;
            }
          } else if (eventType === "done") {
            try {
              const parsed = JSON.parse(payloadStr);
              citationsRef.current = parsed.citations ?? [];
            } catch {
              citationsRef.current = [];
            }
            streamDoneRef.current = true;
          }
        }

        return remaining;
      };

      // Start the typing animation loop
      startTypingAnimation();

      // Read network chunks and feed them into the SSE parser
      (async () => {
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            sseBuffer += decoder.decode(value, { stream: true });
            sseBuffer = processSSEBuffer(sseBuffer);
          }
          // If the stream ended without a done event, mark it done
          if (!streamDoneRef.current) {
            streamDoneRef.current = true;
          }
        } catch {
          setIsStreamActive(false);
          setDisplayedContent("");
        }
      })();
    },
    [getToken, startTypingAnimation]
  );

  // ── When navigating /new → /chat/:id, open pending stream ──────────────────
  useEffect(() => {
    if (!isNew && conversationId && pendingStreamConvId.current === conversationId) {
      pendingStreamConvId.current = null;
      openStream(conversationId);
    }
  }, [isNew, conversationId, openStream]);

  // ── Cleanup on unmount ─────────────────────────────────────────────────────
  useEffect(() => {
    return () => {
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
      }
    };
  }, []);

  // ── Upload mutation ────────────────────────────────────────────────────────
  const uploadMutation = useMutation({
    mutationFn: async (formData: FormData) => {
      const token = await getToken();
      return fetchApi<UploadResponse>("/documents/upload", {
        method: "POST",
        body: formData,
        token: token || undefined,
      });
    },
    onSuccess: (data) => {
      toast.success("Document uploaded. Processing started.");
      setFile(null);
      queryClient.invalidateQueries({ queryKey: ["documents"] });
      if (data.status?.toLowerCase() === "ready") {
        router.replace(`/chat/new?documentId=${data.doc_id}`);
      }
    },
    onError: (error: any) => {
      toast.error(error.message || "Failed to upload document");
    },
  });

  // ── Send mutation ──────────────────────────────────────────────────────────
  const sendMutation = useMutation({
    onMutate: async (messageText: string) => {
      setInput("");

      if (!isNew && conversationId) {
        await queryClient.cancelQueries({ queryKey: ["chat", conversationId] });
        const previousChat = queryClient.getQueryData<ChatHistoryResponse>(["chat", conversationId]);
        const optimisticMsg: Message = {
          id: Date.now(),
          role: "user",
          content: messageText,
          citations: null,
        };
        queryClient.setQueryData<ChatHistoryResponse>(["chat", conversationId], (old) => {
          if (!old) return { messages: [optimisticMsg] };
          return { ...old, messages: [...old.messages, optimisticMsg] };
        });
        return { previousChat };
      }
    },
    mutationFn: async (messageText: string) => {
      const token = await getToken();
      const body = isNew
        ? { document_id: selectedDocumentId, message: messageText }
        : { conversation_id: conversationId, message: messageText };
      return fetchApi<{ status: string; conversation_id: number; message: string }>("/chats/send", {
        method: "POST",
        body: JSON.stringify(body),
        token: token || undefined,
      });
    },
    onSuccess: (data) => {
      queryClient.invalidateQueries({ queryKey: ["conversations"] });

      if (isNew && data.conversation_id) {
        pendingStreamConvId.current = data.conversation_id;
        router.replace(`/chat/${data.conversation_id}`);
      } else if (conversationId) {
        openStream(conversationId);
      }
    },
    onError: (error: any, _vars, context: any) => {
      toast.error(error.message || "Failed to send message");
      setIsStreamActive(false);
      setDisplayedContent("");
      if (context?.previousChat) {
        queryClient.setQueryData(["chat", conversationId], context.previousChat);
      }
    },
  });

  // ── Handlers ───────────────────────────────────────────────────────────────
  const handleSend = (e: React.FormEvent) => {
    e.preventDefault();
    if (!input.trim() || sendMutation.isPending || isStreaming || (isNew && !selectedDocumentId)) return;
    sendMutation.mutate(input);
  };

  const handleUpload = (e: React.FormEvent) => {
    e.preventDefault();
    if (!file) return;
    if (file.size > 10 * 1024 * 1024) return void toast.error("File size should be under 10MB");
    if (file.type !== "application/pdf") return void toast.error("Only PDF files are allowed");
    const fd = new FormData();
    fd.append("file", file);
    uploadMutation.mutate(fd);
  };

  const chooseDocument = (docId: number) => {
    router.replace(`/chat/new?documentId=${docId}`);
  };

  const selectedDocument = documents.find((d) => d.id === selectedDocumentId);
  const messages = chatHistory?.messages || [];

  /* ─── Document Selection Screen ─────────────────────────────────────────── */
  if (isNew && !selectedDocumentId) {
    return (
      <div className="relative h-full overflow-y-auto bg-background">
        <div className="mx-auto w-full max-w-2xl space-y-8 p-6 md:p-10">
          <div className="space-y-3">
            <h1 className="text-2xl md:text-3xl font-bold text-foreground font-heading">
              New conversation
            </h1>
            <p className="text-muted-foreground">
              Upload a PDF or select an existing document to start chatting.
            </p>
          </div>

          {/* Upload */}
          <div className="rounded-lg border border-border p-5">
            <h2 className="text-sm font-medium text-foreground mb-4">Upload PDF</h2>
            <form onSubmit={handleUpload} className="space-y-4">
              <label className="flex flex-col items-center justify-center w-full h-28 rounded-md border-2 border-dashed border-border hover:border-primary/40 hover:bg-muted/50 transition-all cursor-pointer group">
                <div className="flex flex-col items-center gap-1.5">
                  <FileText className="w-6 h-6 text-muted-foreground/50 group-hover:text-primary transition-colors" />
                  <span className="text-sm text-muted-foreground">
                    {file ? file.name : "Click to browse or drag & drop"}
                  </span>
                  {!file && <span className="text-xs text-muted-foreground/50">PDF up to 10MB</span>}
                </div>
                <Input
                  type="file"
                  accept="application/pdf"
                  onChange={(e) => setFile(e.target.files?.[0] || null)}
                  className="hidden"
                />
              </label>
              <button
                type="submit"
                disabled={!file || uploadMutation.isPending}
                className={cn(
                  "w-full h-9 rounded-md text-sm font-medium transition-colors flex items-center justify-center gap-2",
                  file && !uploadMutation.isPending
                    ? "bg-primary text-primary-foreground hover:opacity-90"
                    : "bg-muted text-muted-foreground/50 cursor-not-allowed"
                )}
              >
                {uploadMutation.isPending ? (
                  <><Loader2 className="w-4 h-4 animate-spin" />Uploading…</>
                ) : "Upload PDF"}
              </button>
            </form>
          </div>

          {/* Existing documents */}
          <div className="rounded-lg border border-border p-5">
            <h2 className="text-sm font-medium text-foreground mb-4">Existing documents</h2>
            {isDocumentsLoading ? (
              <div className="space-y-2">
                {[1, 2, 3].map((i) => (
                  <div key={i} className="h-14 rounded-md bg-muted animate-pulse" />
                ))}
              </div>
            ) : documents.length === 0 ? (
              <div className="py-8 text-center rounded-md border border-dashed border-border">
                <FileText className="w-8 h-8 text-muted-foreground/40 mx-auto mb-2" />
                <p className="text-sm text-muted-foreground">No documents yet</p>
              </div>
            ) : (
              <div className="grid grid-cols-1 gap-2">
                {documents.map((doc) => {
                  const normalizedStatus = doc.status?.toLowerCase();
                  const isReady = normalizedStatus === "ready";
                  const isProcessing = normalizedStatus === "processing";
                  return (
                    <button
                      key={doc.id}
                      type="button"
                      disabled={!isReady}
                      onClick={() => chooseDocument(doc.id)}
                      className={cn(
                        "flex items-center gap-3 rounded-md border p-3 text-left transition-colors",
                        isReady
                          ? "border-border hover:border-primary/30 hover:bg-muted/50 cursor-pointer"
                          : "border-border/50 opacity-50 cursor-not-allowed"
                      )}
                    >
                      <FileText className="w-4 h-4 shrink-0 text-muted-foreground" />
                      <div className="min-w-0 flex-1">
                        <p className="text-sm font-medium text-foreground truncate">{doc.file_name}</p>
                        <p className="text-xs text-muted-foreground">
                          {isReady ? "Ready to chat" : isProcessing ? "Processing…" : "Failed"}
                        </p>
                      </div>
                      <span
                        className={cn(
                          "shrink-0 rounded-full px-2 py-0.5 text-[10px] font-medium uppercase tracking-wider",
                          isReady
                            ? "bg-green-100 text-green-700"
                            : isProcessing
                            ? "bg-amber-100 text-amber-700"
                            : "bg-red-100 text-red-700"
                        )}
                      >
                        {normalizedStatus || "unknown"}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </div>
    );
  }

  /* ─── Chat Screen ──────────────────────────────────────────────────────── */
  const canSend = input.trim().length > 0;

  return (
    <div className="relative flex h-full flex-col bg-background">
      {/* Document badge */}
      {isNew && selectedDocument && (
        <div className="flex items-center gap-2 px-5 py-2.5 border-b border-border bg-muted/30">
          <FileText className="w-4 h-4 text-muted-foreground shrink-0" />
          <span className="text-sm text-muted-foreground">
            Chatting with <span className="text-foreground font-medium">{selectedDocument.file_name}</span>
          </span>
        </div>
      )}

      {/* Messages */}
      <main className="flex-1 overflow-y-auto">
        <div className="mx-auto max-w-2xl space-y-6 px-4 py-8 pb-36">

          {/* Empty state */}
          {messages.length === 0 && !isStreaming && (
            <div className="flex flex-col items-center justify-center mt-20 gap-4 text-center">
              <div className="w-12 h-12 rounded-lg bg-primary/5 border border-border flex items-center justify-center">
                <Bot className="w-6 h-6 text-foreground" />
              </div>
              <div>
                <p className="text-base font-medium text-foreground">Ask anything about your document</p>
                <p className="mt-1 text-sm text-muted-foreground">Responses include citations when available.</p>
              </div>
            </div>
          )}

          {/* Persisted messages */}
          {messages.map((msg) => (
            <div
              key={msg.id}
              className={`flex gap-3 ${msg.role === "user" ? "justify-end" : "justify-start"}`}
            >
              {msg.role !== "user" && (
                <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-primary/5 border border-border">
                  <Bot className="h-4 w-4 text-foreground" />
                </div>
              )}

              <div className={`flex max-w-[80%] flex-col ${msg.role === "user" ? "items-end" : "items-start"}`}>
                <div
                  className={cn(
                    "text-sm leading-relaxed",
                    msg.role === "user"
                      ? "rounded-lg rounded-br-sm bg-primary text-primary-foreground px-3.5 py-2.5"
                      : "rounded-lg rounded-bl-sm border border-border px-3.5 py-2.5 text-foreground"
                  )}
                  style={msg.role !== "user" ? { background: "var(--muted)" } : undefined}
                >
                  {msg.role === "user" ? (
                    <p className="whitespace-pre-wrap">{msg.content}</p>
                  ) : (
                    <div className="prose prose-sm max-w-none prose-p:leading-6 prose-pre:rounded-md prose-code:text-primary prose-code:bg-primary/10 prose-code:px-1 prose-code:rounded">
                      <ReactMarkdown>{msg.content}</ReactMarkdown>
                    </div>
                  )}
                </div>

                {msg.citations && msg.citations.length > 0 && (
                  <div className="mt-1.5 flex flex-wrap gap-1.5">
                    {msg.citations.map((cit, idx) => (
                      <span
                        key={idx}
                        className="rounded-full border border-border bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground"
                      >
                        p.{cit.page_number}
                      </span>
                    ))}
                  </div>
                )}
              </div>

              {msg.role === "user" && (
                <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-muted border border-border">
                  <UserIcon className="h-4 w-4 text-muted-foreground" />
                </div>
              )}
            </div>
          ))}

          {/* ── Live streaming bubble ── */}
          {isStreaming && (
            <div className="flex gap-3 justify-start">
              <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-primary/5 border border-border">
                <Bot className="h-4 w-4 text-foreground" />
              </div>
              <div className="flex max-w-[80%] flex-col items-start">
                <div
                  className="rounded-lg rounded-bl-sm border border-border px-3.5 py-2.5 text-sm leading-relaxed text-foreground"
                  style={{ background: "var(--muted)" }}
                >
                  {/* Typing dots until the first real characters are rendered */}
                  {displayedContent === "\u200b" || displayedContent === "" ? (
                    <span className="flex gap-1 py-1">
                      {[0, 1, 2].map((i) => (
                        <span
                          key={i}
                          className="w-1.5 h-1.5 rounded-full bg-primary animate-bounce"
                          style={{ animationDelay: `${i * 0.15}s`, animationDuration: "0.8s" }}
                        />
                      ))}
                    </span>
                  ) : (
                    <div className="prose prose-sm max-w-none prose-p:leading-6 prose-pre:rounded-md prose-code:text-primary prose-code:bg-primary/10 prose-code:px-1 prose-code:rounded">
                      <ReactMarkdown>{displayedContent}</ReactMarkdown>
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}

          <div ref={messagesEndRef} />
        </div>
      </main>

      {/* Input Bar */}
      <div className="absolute bottom-0 left-0 right-0 px-4 pb-5 pt-8 bg-gradient-to-t from-background via-background to-transparent">
        <div className="mx-auto max-w-2xl">
          <form onSubmit={handleSend}>
            <div
              className="rounded-lg border bg-background transition-colors"
              style={{ borderColor: canSend ? "var(--primary)" : "var(--border)" }}
            >
              <Textarea
                ref={textareaRef}
                placeholder={
                  isNew && !selectedDocumentId ? "Select a document first…" : "Message DocWhisper…"
                }
                value={input}
                onChange={(e) => setInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    handleSend(e as any);
                  }
                }}
                className="min-h-[52px] w-full resize-none border-none bg-transparent px-4 pt-3 pb-2 text-sm leading-relaxed text-foreground placeholder:text-muted-foreground focus-visible:ring-0"
                disabled={sendMutation.isPending || isStreaming || (isNew && !selectedDocumentId)}
                style={{ maxHeight: 160 }}
              />

              <div className="flex items-center justify-between px-3 py-2 border-t border-border">
                <button
                  type="button"
                  className="flex items-center gap-1.5 px-2 py-1 rounded text-muted-foreground hover:text-foreground hover:bg-muted transition-colors text-xs"
                  aria-label="Attach file"
                >
                  <Paperclip className="h-3.5 w-3.5" />
                  <span>Attach</span>
                </button>

                <button
                  type="submit"
                  disabled={!canSend || sendMutation.isPending || isStreaming || (isNew && !selectedDocumentId)}
                  className={cn(
                    "flex h-8 w-8 items-center justify-center rounded-md transition-colors",
                    canSend && !isStreaming
                      ? "bg-primary text-primary-foreground hover:opacity-90"
                      : "bg-muted text-muted-foreground/50 cursor-not-allowed"
                  )}
                >
                  {isStreaming ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <ArrowUpIcon className="h-4 w-4" />
                  )}
                  <span className="sr-only">Send</span>
                </button>
              </div>
            </div>
            <p className="text-center mt-1.5 text-xs text-muted-foreground/60">
              Press Enter to send · Shift+Enter for new line
            </p>
          </form>
        </div>
      </div>
    </div>
  );
}
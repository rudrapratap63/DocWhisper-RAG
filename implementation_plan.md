# DocWhisper → Advanced RAG: Feature Upgrade Plan

## Where You Are Now vs Where You're Going

```mermaid
graph LR
    subgraph Current["❌ Current DocWhisper (Basic RAG)"]
        A["Upload PDF"] --> B["Basic Chunking<br/>(1000 chars, 200 overlap)"]
        B --> C["Dense Embed<br/>(MiniLM-L6)"]
        C --> D["Qdrant Store"]
        E["User Query"] --> F["Dense Search<br/>(k=4, cosine)"]
        F --> G["Stuff into Prompt"]
        G --> H["LLM Response<br/>(Groq Llama 3.3)"]
        H --> I["Polling (2s)"]
    end

    subgraph Target["✅ Target DocWhisper (Advanced RAG)"]
        A2["Upload PDF/DOCX/TXT"] --> B2["Parent-Child Chunking"]
        B2 --> C2["Dense + Sparse Embed"]
        C2 --> D2["Qdrant Store"]
        E2["User Query"] --> Q2["Query Transform<br/>(HyDE / Multi-Query)"]
        Q2 --> F2["Hybrid Search<br/>(Dense + BM25 + RRF)"]
        F2 --> R2["Reranking<br/>(Cross-encoder)"]
        R2 --> G2["Agentic Loop<br/>(Grade → Rewrite → Retry)"]
        G2 --> H2["SSE Streaming<br/>(token-by-token)"]
    end

    style Current fill:#1a1a2e,stroke:#e94560,color:#fff
    style Target fill:#1a1a2e,stroke:#00d2ff,color:#fff
```

---

## Current Architecture Snapshot

| Component | What You Have | Limitation |
|---|---|---|
| **Chunking** | `RecursiveCharacterTextSplitter` (1000/200) | No context preservation, blind splitting |
| **Search** | Dense-only cosine similarity (k=4) | Misses keyword matches, low recall |
| **Reranking** | ❌ None | All 4 results treated equally |
| **Query Handling** | Raw query → direct search | Poorly worded queries = bad results |
| **Response Delivery** | Polling every 2 seconds | Laggy UX, wasted API calls |
| **Agentic Logic** | ❌ None | No self-correction, no quality gate |
| **Document Types** | PDF only | Can't handle DOCX, TXT, images |
| **Evaluation** | ❌ None | No way to measure quality |
| **Observability** | ❌ None | Can't debug bad retrievals |
| **Conversation Memory** | Last 6 messages hardcoded | Breaks on long conversations |

---

## Proposed Features (4 Tiers)

> [!IMPORTANT]
> **Tier 0 (Foundation Fixes)** should be done first — these are bugs and issues in the current codebase that will cause problems when adding new features.

---

## Tier 0: Foundation Fixes (Before Adding Anything New)

These aren't features — they're existing issues that need fixing.

| # | Fix | Why It Matters |
|---|---|---|
| 0.1 | **Rename `proxy.ts` → `middleware.ts`** | Route protection is currently **broken** — Next.js ignores `proxy.ts` |
| 0.2 | **Remove `.env` from git, add to `.gitignore`** | Real API keys (Groq, Supabase service_role, Clerk) are exposed in the repo |
| 0.3 | **Fix Qdrant URL inconsistency** | `index_document` hardcodes `http://qdrant:6333` but `process_chat` uses `settings.QDRANT_URL` |
| 0.4 | **Fix RQ + async mismatch** | Worker tasks are `async def` but RQ doesn't natively support asyncio — use `asyncio.run()` wrapper |
| 0.5 | **Add cascade deletes to models** | Deleting a user leaves orphaned documents, conversations, and messages |
| 0.6 | **Remove dead code** | `security.py`, `LoginValidation`, `UserCreate` schemas, `ruixen-moon-chat.tsx` are unused |
| 0.7 | **Set `echo=False`** on SQLAlchemy engine | Currently logs every SQL query (performance + security issue) |

---

## Tier 1: Core RAG Upgrades (Highest Impact)

These are the features that transform basic RAG into advanced RAG. Each one directly improves retrieval quality.

---

### 1.1 — SSE Streaming (Server-Sent Events)

**What:** Stream LLM responses token-by-token instead of polling every 2 seconds.

**Why it matters:**
```
Current:  User sends query → waits 5-10s → gets full response at once
                              (polls 2-3 times, sees nothing)

Upgrade:  User sends query → sees first token in ~500ms → watches response build
                              (feels instant, like ChatGPT)
```

**Architecture change:**
```
Backend:  POST /chats/send → returns StreamingResponse (SSE)
          Each token: data: {"token": "The", "done": false}
          Final:      data: {"token": "", "done": true, "citations": [...]}

Frontend: EventSource API or fetch + ReadableStream
          Append tokens to UI in real-time
```

**Impact:** Most visible UX improvement. Eliminates the "dead wait" feeling. Every modern AI product uses this.

**Effort:** Medium — Groq SDK already supports streaming via `stream=True`.

---

### 1.2 — Hybrid Search (Dense + Sparse + RRF)

**What:** Add BM25 keyword search alongside your existing dense vector search, then merge results using Reciprocal Rank Fusion.

**Why it matters:**
```
Query: "What is the EBITDA margin for Q3 2024?"

Dense search (current):  Finds chunks about "financial performance" and "margins"
                         but might MISS the exact chunk containing "EBITDA"

BM25 keyword search:     Finds chunks containing the exact word "EBITDA"
                         but might miss semantically similar chunks

Hybrid (Dense + BM25):   Finds BOTH — precise keyword match AND semantic matches
                         RRF merges them into one ranked list
```

**Architecture change:**
- Qdrant already supports [sparse vectors](https://qdrant.tech/documentation/concepts/vectors/#sparse-vectors) natively
- At ingestion time: store both dense embedding + sparse BM25 vector per chunk
- At query time: run both searches, merge with RRF formula: `score = Σ 1/(k + rank_i)`
- No extra service needed — Qdrant handles everything

**Impact:** Biggest retrieval quality improvement. Studies show hybrid search improves recall by 15-25% over dense-only.

**Effort:** Medium — Qdrant has native sparse vector support.

---

### 1.3 — Reranking (Cross-Encoder)

**What:** After hybrid search returns top-20 results, use a cross-encoder model to deeply score each (query, chunk) pair and return only the top-5.

**Why it matters:**
```
Step 1: Hybrid search returns 20 candidates (fast but approximate)
Step 2: Cross-encoder reads query + each chunk TOGETHER
        → understands nuance: "Q3 revenue" ≠ "Q3 expenses"
        → scores true relevance, not just similarity
Step 3: Return only top-5 most relevant chunks to LLM
```

**Two options:**
| Option | Cost | Quality | Latency |
|---|---|---|---|
| **Cohere Rerank v3** (API) | Free tier: 1K/month | Excellent | ~200ms |
| **Local cross-encoder** (sentence-transformers) | Free forever | Good | ~500ms |

**Recommendation:** Start with a local cross-encoder (`cross-encoder/ms-marco-MiniLM-L-6-v2`) — free, no API dependency, good enough. Swap to Cohere later if needed.

**Impact:** Dramatically reduces irrelevant chunks reaching the LLM. Directly improves answer quality.

**Effort:** Low — just a scoring + sorting step between search and LLM.

---

### 1.4 — Parent-Child Chunking

**What:** Instead of one-size-fits-all chunks, create two levels: small "child" chunks for precise search, linked to larger "parent" chunks for full context.

**Why it matters:**
```
Current (flat chunking):
  "The company reported EBITDA of $2.4B in Q3..."  [chunk #47, 1000 chars]
  → Search finds this chunk ✅
  → But the chunk is cut mid-paragraph, missing context ❌

Parent-child chunking:
  Parent: Full section "Q3 Financial Performance" [2000-3000 chars]
  Children: 3-4 small chunks [300-500 chars each] — used for SEARCH
  → Search matches child chunk: "EBITDA of $2.4B" ✅
  → LLM receives the PARENT chunk: full context ✅
```

**Architecture change:**
- Store parent chunks and child chunks in Qdrant with `parent_id` metadata
- Search against child chunks (more precise matching)
- Return parent chunks to LLM (more complete context)

**Impact:** Better search precision + richer LLM context. Solves the "chunk boundary" problem.

**Effort:** Medium — requires refactoring the document parser and Qdrant storage.

---

## Tier 2: Intelligence Layer (Making It "Agentic")

These features add reasoning and self-correction to the pipeline.

---

### 2.1 — Query Transformation (HyDE + Multi-Query)

**What:** Transform the user's raw query before searching, to improve retrieval quality.

**Two techniques:**

**HyDE (Hypothetical Document Embeddings):**
```
User query:     "What were the risks mentioned?"
HyDE generates: "The key risks identified include market volatility,
                 regulatory changes, and supply chain disruptions..."
Search with:    The hypothetical answer (better embedding match!)
```

**Multi-Query Expansion:**
```
User query:     "What were the risks?"
Expanded to:    1. "What risk factors were identified?"
                2. "What threats or challenges were mentioned?"
                3. "What potential problems does the document highlight?"
Search with:    All 3 queries → deduplicate results
```

**Impact:** Handles vague or poorly-worded queries. Users don't always know the exact terminology in the document.

**Effort:** Low-Medium — one additional LLM call before search.

---

### 2.2 — LangGraph Agentic Loop (Self-Correcting RAG)

**What:** Instead of a single retrieve → generate pipeline, build a state machine that can detect bad retrieval and retry.

```mermaid
graph TD
    A["User Query"] --> B["Router"]
    B -->|"Needs retrieval"| C["Retrieve (Hybrid + Rerank)"]
    B -->|"Chitchat"| G["Direct Response"]
    C --> D["Grader: Are chunks relevant?"]
    D -->|"Yes (score > 0.7)"| E["Generate Answer"]
    D -->|"No"| F["Rewrite Query"]
    F -->|"max 2 retries"| C
    E --> H["Hallucination Check"]
    H -->|"Faithful"| I["Return to User"]
    H -->|"Hallucinated"| E

    style A fill:#0f3460,stroke:#00d2ff,color:#fff
    style D fill:#533483,stroke:#e94560,color:#fff
    style F fill:#e94560,stroke:#fff,color:#fff
    style H fill:#533483,stroke:#e94560,color:#fff
    style I fill:#0a8754,stroke:#00d2ff,color:#fff
```

**Nodes:**
| Node | What It Does |
|---|---|
| **Router** | Decides: does this query need document retrieval, or is it just chitchat? |
| **Retriever** | Runs hybrid search + reranking |
| **Grader** | LLM checks: "Is this chunk actually relevant to the question?" |
| **Rewriter** | If chunks aren't relevant, LLM rephrases the query and retries |
| **Generator** | Produces the final answer from relevant chunks |
| **Hallucination Check** | LLM verifies: "Is this answer supported by the chunks?" |

**Impact:** This is the "wow factor" feature. It's what separates a junior RAG project from a production-grade system. Self-correction is how real enterprise RAG products work.

**Effort:** High — requires LangGraph, multiple LLM calls per query, careful state management.

---

### 2.3 — Contextual Compression

**What:** Before sending retrieved chunks to the LLM, compress them to remove irrelevant sentences.

```
Retrieved chunk (500 tokens):
  "The company was founded in 1985. It has offices in 12 countries.
   In Q3 2024, revenue reached $2.4B, up 15% YoY. The CEO made
   a statement about future growth plans..."

User's question: "What was Q3 revenue?"

Compressed chunk (50 tokens):
  "In Q3 2024, revenue reached $2.4B, up 15% YoY."
```

**Impact:** Reduces noise, saves tokens, improves answer precision. Especially useful for long documents.

**Effort:** Low — one LLM call or use LangChain's `ContextualCompressionRetriever`.

---

## Tier 3: Production Polish

These features make DocWhisper feel like a real product.

---

### 3.1 — Multi-Format Document Support

**What:** Support DOCX, TXT, Markdown, and CSV — not just PDF.

| Format | Parser | Effort |
|---|---|---|
| `.docx` | `python-docx` or LangChain's `Docx2txtLoader` | Low |
| `.txt` / `.md` | LangChain's `TextLoader` | Very Low |
| `.csv` | `pandas` + custom chunking | Low |
| `.pptx` | `python-pptx` or LangChain's `UnstructuredPowerPointLoader` | Medium |

**Impact:** Makes the app practical for real-world use. Most enterprise documents aren't PDFs.

---

### 3.2 — Conversation Memory Management

**What:** Replace the hardcoded "last 6 messages" with intelligent context window management.

**Options:**
| Strategy | How It Works |
|---|---|
| **Sliding window** | Keep last N messages (current approach, but configurable) |
| **Token-aware window** | Keep as many messages as fit in the token budget |
| **Summary memory** | Periodically summarize old messages, keep summary + recent messages |
| **Hybrid** | Summary of older messages + full recent messages |

**Impact:** Enables long, multi-turn conversations without losing context or hitting token limits.

---

### 3.3 — Document Analytics Dashboard

**What:** Show users insights about their documents and usage.

**Metrics to display:**
- Documents uploaded, processing status
- Chunks per document, total chunks
- Most-queried documents
- Average response quality (if Ragas is added)
- Query history with timestamps

**Impact:** Makes the app feel premium. Users love seeing data about their usage.

---

### 3.4 — Dark Mode + UI Polish

**What:** Currently only light theme CSS is defined. Add proper dark mode with theme toggle.

**Impact:** Every modern developer tool has dark mode. It's expected.

---

### 3.5 — Document Deletion + Conversation Management

**What:** Add missing DELETE endpoints:
- Delete a document (also removes its vectors from Qdrant)
- Delete a conversation (cascade to messages)
- Rename a conversation

**Impact:** Basic CRUD that's currently missing. Users can't clean up their data.

---

## Tier 4: Differentiating Features (Resume Gold)

These features make DocWhisper stand out from every other RAG project.

---

### 4.1 — Ragas Evaluation Pipeline

**What:** Quantifiable quality metrics for your RAG pipeline using the [Ragas](https://docs.ragas.io/) framework.

**Metrics:**
| Metric | What It Measures |
|---|---|
| **Faithfulness** | Is the answer grounded in the retrieved chunks? (no hallucination) |
| **Answer Relevancy** | Does the answer address the user's question? |
| **Context Precision** | Are the retrieved chunks actually relevant? |
| **Context Recall** | Did we retrieve all the relevant chunks? |

**Impact:** You can say in interviews: *"I improved retrieval precision from 0.72 to 0.91 by adding hybrid search + reranking."* Numbers beat stories.

**Effort:** Medium — requires curating 30-50 QA pairs manually from test documents.

---

### 4.2 — LangSmith / Langfuse Observability

**What:** Trace every step of every query through your pipeline.

```
Query: "What is Q3 revenue?"
├── [Query Transform]  took 340ms, cost $0.001
├── [Hybrid Search]    returned 20 chunks, took 45ms
├── [Reranker]         scored 20 → kept top 5, took 180ms
├── [Grader]           3/5 chunks passed, took 280ms
├── [Generator]        200 tokens out, took 1.2s, cost $0.003
└── Total: 2.05s, $0.004
```

**Impact:** Debug exactly why a query returned a bad answer. Essential for any serious RAG system.

**Effort:** Low — LangSmith/Langfuse have Python SDKs with near-zero setup. Free tiers available.

---

### 4.3 — Multi-LLM Support

**What:** Let users choose their LLM provider or configure fallback chains.

| Provider | Model | Speed | Cost |
|---|---|---|---|
| Groq (current) | Llama 3.3 70B | ⚡ Very fast | Free tier |
| OpenAI | GPT-4o | Fast | $5/1M input |
| Anthropic | Claude Sonnet | Fast | $3/1M input |
| Local (Ollama) | Llama 3.1 8B | Slow | Free |

**Impact:** Flexibility. Some queries need GPT-4o quality; others are fine with free Groq. Also: if Groq goes down, fallback to another provider.

---

### 4.4 — Citation Highlighting with Page Preview

**What:** When the AI cites "[Source: Page 5]", let users click to see the actual page with the relevant text highlighted.

**Impact:** Builds trust. Users can verify the AI's answer against the source document.

---

### 4.5 — Export Conversations

**What:** Export chat history as Markdown or PDF.

**Impact:** Small feature, high polish. Users in enterprise contexts need to share findings.

---

## Recommended Implementation Order

```mermaid
gantt
    title DocWhisper Upgrade Roadmap
    dateFormat  YYYY-MM-DD
    axisFormat  %b %d

    section Tier 0: Fixes
    Foundation fixes (0.1-0.7)     :t0, 2026-06-10, 2d

    section Tier 1: Core RAG
    SSE Streaming (1.1)            :t1, after t0, 3d
    Hybrid Search + RRF (1.2)      :t2, after t1, 3d
    Reranking (1.3)                :t3, after t2, 2d
    Parent-Child Chunking (1.4)    :t4, after t3, 3d

    section Tier 2: Intelligence
    Query Transformation (2.1)     :t5, after t4, 2d
    LangGraph Agentic Loop (2.2)   :t6, after t5, 4d
    Contextual Compression (2.3)   :t7, after t6, 1d

    section Tier 3: Polish
    Multi-format docs (3.1)        :t8, after t7, 2d
    Memory management (3.2)        :t9, after t8, 2d
    Dark mode + UI (3.4)           :t10, after t9, 2d
    Delete endpoints (3.5)         :t11, after t10, 1d

    section Tier 4: Differentiators
    Ragas Evaluation (4.1)         :t12, after t11, 3d
    Observability (4.2)            :t13, after t12, 1d
    Multi-LLM (4.3)               :t14, after t13, 2d
```

---

## The "Before vs After" Resume Impact

| Metric | Before (Current) | After (All Tiers) |
|---|---|---|
| Search method | Dense-only cosine | Hybrid Dense + BM25 + RRF + Reranking |
| Chunking strategy | Flat 1000-char splits | Parent-child hierarchical |
| Query handling | Raw query → search | HyDE + Multi-query expansion |
| Response delivery | 2s polling | Real-time SSE streaming |
| Self-correction | None | LangGraph grader + rewriter + retry |
| Document types | PDF only | PDF, DOCX, TXT, MD, CSV |
| Quality metrics | None | Ragas (faithfulness, precision, recall) |
| Observability | None | LangSmith/Langfuse full tracing |
| LLM flexibility | Groq only | Multi-provider with fallback |

> [!TIP]
> **You don't need to implement ALL of these.** Even just Tier 0 + Tier 1 (SSE streaming + Hybrid search + Reranking + Parent-child chunking) would make this a **significantly more impressive** project than 95% of RAG projects on GitHub.

---

## Open Questions For You

1. **Which tier excites you most?** — I can deep-dive into any specific feature's implementation details.
2. **Do you want to keep learning by building yourself**, or do you want me to implement features for you?
3. **Priority preference:** Do you care more about **visible UX improvements** (streaming, dark mode, dashboard) or **invisible quality improvements** (hybrid search, reranking, agentic loop)?
4. **Timeline:** Are you targeting a specific deadline (e.g., portfolio review, interview)?

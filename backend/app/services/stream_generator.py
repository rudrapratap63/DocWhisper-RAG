import json
import asyncio
from fastapi import Request
from app.core.queue import redis_client, queue, sync_redis_client
from app.worker.tasks import process_chat


async def stream_generator(conversation_id: str, request: Request):
    """
    Async generator for SSE streaming.

    Flow (order matters — this eliminates the race condition):
      1. Subscribe to the pub/sub channel
      2. Read the pending job payload from Redis (stored by POST /send)
      3. Enqueue the RQ job — the worker will start publishing tokens
      4. Listen for tokens and yield them as SSE events

    Because we subscribe BEFORE enqueuing, we are guaranteed to receive
    every single token the worker publishes.

    `await asyncio.sleep(0)` after every yield forces the event loop to let
    uvicorn actually send the HTTP chunk before we fetch the next token.
    """
    pubsub_obj = redis_client.pubsub()
    channel_name = f"stream:{conversation_id}"

    # ── Step 1: Subscribe FIRST ──────────────────────────────────────────────
    await pubsub_obj.subscribe(channel_name)

    # ── Step 2: Read the pending job info stored by POST /send ───────────────
    pending_key = f"pending_job:{conversation_id}"
    job_data_raw = await redis_client.get(pending_key)

    if job_data_raw:
        # Delete the key so it can't be replayed
        await redis_client.delete(pending_key)

        job_data = json.loads(job_data_raw)

        # ── Step 3: NOW enqueue the RQ job ───────────────────────────────────
        # The subscription is already active, so no tokens will be lost.
        queue.enqueue(
            process_chat,
            query=job_data["query"],
            current_user_id=job_data["current_user_id"],
            target_doc_id=job_data["target_doc_id"],
            chat_history=job_data["chat_history"],
            conversation_id=job_data["conversation_id"],
            job_timeout=3600,
        )

    # ── Step 4: Listen and yield tokens ──────────────────────────────────────
    try:
        async for message in pubsub_obj.listen():
            if await request.is_disconnected():
                break

            if message["type"] != "message":
                continue

            data: str = message["data"]

            # We expect all messages from the worker to be JSON-encoded now,
            # either {"token": "..."} or {"done": True, "citations": [...]}.
            # JSON encoding ensures that newlines and spaces in tokens are escaped
            # properly and don't break the SSE text format.
            try:
                parsed = json.loads(data)
                if isinstance(parsed, dict) and parsed.get("done") is True:
                    yield f"event: done\ndata: {data}\n\n"
                    await asyncio.sleep(0)
                    break
                else:
                    yield f"event: token\ndata: {data}\n\n"
                    await asyncio.sleep(0)
            except (json.JSONDecodeError, TypeError):
                # Fallback just in case raw text was sent
                safe_data = json.dumps({"token": data})
                yield f"event: token\ndata: {safe_data}\n\n"
                await asyncio.sleep(0)

    finally:
        await pubsub_obj.unsubscribe(channel_name)
        await pubsub_obj.aclose()
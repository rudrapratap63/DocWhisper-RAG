import json
from fastapi import Request
from app.core.queue import redis_client


async def stream_generator(conversation_id: str, request: Request):
    """
    Async generator for SSE streaming.

    Listens to the Valkey pub/sub channel for this conversation.
    - Regular messages are yielded as `event: token` SSE events.
    - A JSON payload with {"done": true} signals the end of the stream:
      yields a final `event: done` SSE event with citations, then closes.
    """
    pubsub_obj = redis_client.pubsub()
    channel_name = f"stream:{conversation_id}"

    await pubsub_obj.subscribe(channel_name)

    try:
        async for message in pubsub_obj.listen():
            # Stop immediately if the client closed the browser tab / navigated away
            if await request.is_disconnected():
                break

            if message["type"] != "message":
                # Skip subscription confirmation and other control messages
                continue

            data: str = message["data"]

            # Check if this is the DONE signal from the worker
            try:
                parsed = json.loads(data)
                if isinstance(parsed, dict) and parsed.get("done") is True:
                    # Send the final event with citations, then close
                    yield f"event: done\ndata: {data}\n\n"
                    break
            except (json.JSONDecodeError, TypeError):
                # Not JSON — it's a regular token string, forward it
                pass

            # Yield the token as a standard SSE event
            print("token: ", data)
            yield f"event: token\ndata: {data}\n\n"

    finally:
        await pubsub_obj.unsubscribe(channel_name)
        await pubsub_obj.aclose()
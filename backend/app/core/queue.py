import os
import redis
from redis.asyncio import Redis
from rq import Queue
from app.core.config import settings 

redis_host = settings.REDIS_HOST

# Async client — used by the API layer (stream_generator) for pub/sub subscribe
redis_client = Redis(
    host=redis_host,
    port=6379,
    decode_responses=True,
)

# Sync client — used by the RQ worker (tasks.py) for pub/sub publish + RQ queue
sync_redis_client = redis.Redis(
    host=redis_host,
    port=6379,
    decode_responses=True,
)

queue = Queue(connection=sync_redis_client)
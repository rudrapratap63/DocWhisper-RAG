from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import StreamingResponse
from sqlalchemy import desc, select
from sqlalchemy.ext.asyncio import AsyncSession
from app.db.models import Role, User
from app.api.deps import get_current_user, get_db
from app.db.models import Conversation, ChatMessage

from app.core.queue import sync_redis_client
from app.schemas.chat_schema import ChatRequest, ChatHistoryResponse, MessageResponse
from app.services.stream_generator import stream_generator

import json

router = APIRouter(prefix="/chats", tags=["Chats"])


@router.post("/send")
async def send_message(
    request: ChatRequest,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    if request.conversation_id is None:
        # for first message we have to create conversation_id
        if not request.document_id:
            raise HTTPException(400, "document_id required for new chats")

        new_conv = Conversation(
            user_id=current_user.id,
            document_id=request.document_id,
            title=request.message[:30] + "...",
        )
        db.add(new_conv)
        await db.commit()
        await db.refresh(new_conv)

        active_conversation_id = new_conv.id
        target_doc_id = new_conv.document_id
    else:
        active_conversation_id = request.conversation_id
        stmt = select(Conversation).where(Conversation.id == active_conversation_id)
        result = await db.execute(stmt)
        user_conversation = result.scalars().first()
        if not user_conversation:
            raise HTTPException(404, "Conversation not found")
        if user_conversation.user_id != current_user.id:
            raise HTTPException(403, "user not have access to this conversation")
        
        target_doc_id = user_conversation.document_id

    user_msg = ChatMessage(
        conversation_id=active_conversation_id, content=request.message, role=Role.USER
    )
    db.add(user_msg)
    await db.commit()

    # Fetch history
    stmt = (
        select(ChatMessage)
        .where(ChatMessage.conversation_id == active_conversation_id)
        .order_by(desc(ChatMessage.created_at))
        .limit(6)
    )
    result = await db.execute(stmt)
    chat_history_db = result.scalars().all()
    
    chat_history = [{"role": msg.role.value, "content": msg.content} for msg in reversed(chat_history_db)]

    # ── Store the pending job info in Redis ───────────────────────────────────
    # We do NOT enqueue the RQ job here.  The /stream endpoint will subscribe
    # to the pub/sub channel FIRST, then enqueue the job.  This eliminates the
    # race condition where the worker could finish publishing tokens before the
    # API has subscribed.
    pending_key = f"pending_job:{active_conversation_id}"
    job_payload = json.dumps({
        "query": request.message,
        "current_user_id": current_user.id,
        "target_doc_id": target_doc_id,
        "chat_history": chat_history,
        "conversation_id": active_conversation_id,
    })
    # Store with a 60-second TTL — if the stream is never opened, the key
    # expires automatically so we don't leak memory.
    sync_redis_client.setex(pending_key, 60, job_payload)

    return {
        "status": "processing",
        "conversation_id": active_conversation_id, 
        "message": "AI is thinking...",
    }
    
@router.get("/stream")
async def get_stream_response(conversation_id: str, request: Request):
    return StreamingResponse(
        stream_generator(conversation_id, request),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "X-Accel-Buffering": "no",
            "Connection": "keep-alive",
        },
    )

@router.get("/{conversation_id}", response_model=ChatHistoryResponse)
async def get_chat_history(
    conversation_id: int,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    # Verify ownership
    stmt = select(Conversation).where(Conversation.id == conversation_id)
    result = await db.execute(stmt)
    user_conversation = result.scalars().first()
    
    if not user_conversation:
        raise HTTPException(404, "Conversation not found")
    if user_conversation.user_id != current_user.id:
        raise HTTPException(403, "Access denied")

    # Fetch messages in chronological order
    stmt = (
        select(ChatMessage)
        .where(ChatMessage.conversation_id == conversation_id)
        .order_by(ChatMessage.created_at.asc())
    )
    result = await db.execute(stmt)
    messages = result.scalars().all()

    return ChatHistoryResponse(
        messages=[
            MessageResponse(
                id=msg.id,
                role=msg.role.value,
                content=msg.content,
                citations=msg.citations # type: ignore
            )
            for msg in messages
        ]
    )

@router.get("/")
async def list_conversations(
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    stmt = (
        select(Conversation)
        .where(Conversation.user_id == current_user.id)
        .order_by(desc(Conversation.created_at))
    )
    result = await db.execute(stmt)
    conversations = result.scalars().all()
    
    return conversations

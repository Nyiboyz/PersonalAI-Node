"""
PersonalAI fleet — Modal endpoint node TEMPLATE (v3.3, docs example).

WHAT THIS IS
    A small Modal app that serves ONE chat model on a GPU behind an
    authenticated HTTPS endpoint. In the Worker Fleet UI it is
    registered as a node of kind "modal" (e.g. NODE_ID "modal-gpu-1")
    with the model(s) it serves and capability "chat" only.

WHAT THIS IS NOT
    - It is NOT the PersonalAI Node app. Modal is serverless: there is
      no always-on VM, no claim polling, no browser/sandbox/custom
      tools. The Worker must call this endpoint directly for jobs
      routed to the modal node; the endpoint never polls /claim.
    - It is NOT tested/working out of the box. It was written as a
      documented template without a Modal account. You must pick a
      model, deploy it, and test it yourself before routing real jobs.

REQUIREMENTS (honest)
    - A Modal account (modal.com). Modal has offered monthly free
      credits (commonly $30/month on the starter plan) — check the
      current pricing/credit terms in your account; GPU time beyond
      credit is billed. Set spend limits / max_containers.
    - `pip install modal fastapi`, then `modal setup` once.
    - A Modal Secret named "personalai-modal" containing
      MODAL_ENDPOINT_TOKEN=<long random token>. The Worker sends it as
      `Authorization: Bearer <token>`. Never deploy unauthenticated:
      an open GPU endpoint will be found and abused at your cost.
    - A model you are allowed to use (check its licence / HF gating).
      MODEL_ID below is an example small instruct model; bigger models
      need bigger GPUs (gpu="A10G" / "A100") and cost more per second.
      For production throughput, prefer a vLLM-based Modal example
      over this transformers pipeline — this template favours clarity.

DEPLOY
    modal secret create personalai-modal MODAL_ENDPOINT_TOKEN=<token>
    modal deploy docs/modal_app.py
    # Note the printed https://...modal.run URL, then in the Worker
    # Fleet UI register: id=modal-gpu-1, kind=modal,
    # models=[<MODEL_ID>], capabilities=[chat], endpoint=<url>,
    # token=<same token, stored as a Worker secret, never in code>.

CONTRACT (what the Worker should expect)
    GET  /health  -> {"ok": true, "nodeId": ..., "kind": "modal",
                      "models": [MODEL_ID], "capabilities": ["chat"]}
    POST /chat    Authorization: Bearer <token>
                  {"messages": [{"role": "user", "content": "..."}],
                   "model": "<optional; must equal MODEL_ID if sent>"}
               -> {"reply": "...", "modelUsed": MODEL_ID,
                   "nodeId": NODE_ID}
    Wrong/missing token -> 401. Wrong model -> 400 (the Worker should
    route that job to a node that declared the requested model).

LIMITS TO EXPECT
    - Cold starts: first request after idle loads the model onto the
      GPU (tens of seconds to minutes). scaledown_window below keeps
      it warm briefly; keeping it warm 24/7 burns credit fast.
    - transformers generation here is single-request, non-streaming,
      and chat-template behaviour varies by model. Test with your
      exact model before trusting replies.
"""

import os

import modal
from fastapi import FastAPI, Header, HTTPException, Request

NODE_ID = os.environ.get("NODE_ID", "modal-gpu-1")
MODEL_ID = os.environ.get("MODEL_ID", "Qwen/Qwen3-4B-Instruct-2507")

app = modal.App("personalai-modal-node")

image = modal.Image.debian_slim(python_version="3.12").pip_install(
    "fastapi[standard]",
    "transformers",
    "torch",
    "accelerate",
)

_pipe = None  # loaded lazily on first /chat (the GPU cold start)


def _check_token(authorization: str | None) -> None:
    expected = os.environ.get("MODAL_ENDPOINT_TOKEN", "")
    if not expected or authorization != f"Bearer {expected}":
        raise HTTPException(status_code=401, detail="unauthorized")


def _load_pipe():
    global _pipe
    if _pipe is None:
        # If this fails (gated model, OOM, wrong GPU), /chat is down —
        # check `modal app logs personalai-modal-node`.
        from transformers import pipeline

        _pipe = pipeline(
            "text-generation",
            model=MODEL_ID,
            device_map="auto",
            torch_dtype="auto",
        )
    return _pipe


@app.function(image=image)
@modal.fastapi_endpoint(method="GET", label="health")
def health():
    # CPU-only and no model load: safe/cheap for Fleet UI checks.
    return {
        "ok": True,
        "nodeId": NODE_ID,
        "kind": "modal",
        "models": [MODEL_ID],
        "capabilities": ["chat"],
    }


@app.function(
    image=image,
    gpu="T4",  # example only: match GPU VRAM to your model size
    secrets=[modal.Secret.from_name("personalai-modal")],
    scaledown_window=300,  # stay warm 5 min after last request, then scale to zero
    max_containers=1,  # cost guard: never run parallel GPU containers
    timeout=600,
)
@modal.fastapi_endpoint(method="POST", label="chat")
async def chat(request: Request, authorization: str | None = Header(default=None)):
    _check_token(authorization)
    body = await request.json()
    requested = body.get("model")
    if requested and requested != MODEL_ID:
        raise HTTPException(
            status_code=400,
            detail=f"not-for-this-node: this endpoint serves {MODEL_ID}, not {requested}",
        )
    messages = body.get("messages") or []
    if not messages and body.get("message"):
        messages = [{"role": "user", "content": str(body["message"])}]
    if not messages:
        raise HTTPException(status_code=400, detail="messages (or message) required")
    pipe = _load_pipe()
    # apply_chat_template exists on instruct-model tokenizers; if
    # your model lacks one, build the prompt string yourself here.
    prompt = pipe.tokenizer.apply_chat_template(
        messages, tokenize=False, add_generation_prompt=True
    )
    output = pipe(
        prompt,
        max_new_tokens=int(body.get("maxTokens") or 1024),
        do_sample=False,
        return_full_text=False,
    )
    return {
        "reply": output[0]["generated_text"].strip(),
        "modelUsed": MODEL_ID,
        "nodeId": NODE_ID,
    }

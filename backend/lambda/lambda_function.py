"""Private Clambon trial API. Deploy behind the HTTP API JWT authorizer only."""

import base64
import binascii
import json
import os
import re
import uuid

import boto3
from botocore.config import Config
from botocore.exceptions import BotoCoreError, ClientError, ReadTimeoutError

ISSUER = "https://cognito-idp.ap-northeast-1.amazonaws.com/ap-northeast-1_0bcKFtICr"
CLIENT_ID = "63239cncb69bm2s0rm3iq8jba4"
MODEL_ID = "amazon.nova-lite-v1:0"
MAX_BYTES = 128 * 1024


def reply(status, payload):
    return {"statusCode": status, "headers": {
        "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store"
    }, "body": json.dumps(payload, ensure_ascii=False)}


def runtime_arn():
    value = os.environ.get("AGENT_RUNTIME_ARN", "")
    if not re.fullmatch(r"arn:aws:bedrock-agentcore:ap-northeast-1:106452922849:runtime/clambon_ai_agent-[A-Za-z0-9]+", value):
        return ""
    return value


def enabled():
    return os.environ.get("AI_ENABLED", "false") == "true" and bool(runtime_arn())


def lambda_handler(event, context):
    # These claims must be inserted by API Gateway's JWT authorizer, never decoded
    # from a browser-supplied body or Authorization header in this handler.
    if not isinstance(event, dict):
        return reply(401, {"error": "unauthorized"})
    request = event.get("requestContext") or {}
    claims = ((request.get("authorizer") or {}).get("jwt") or {}).get("claims") or {}
    if not isinstance(claims, dict) or claims.get("iss") != ISSUER or claims.get("client_id") != CLIENT_ID or claims.get("token_use") != "access":
        return reply(401, {"error": "unauthorized"})
    if "openid" not in str(claims.get("scope", "")).split():
        return reply(403, {"error": "forbidden"})
    allowed = os.environ.get("ALLOWED_USER_SUB", "")
    if not allowed or claims.get("sub") != allowed:
        return reply(403, {"error": "forbidden"})
    if event.get("routeKey") != "POST /ask" or (request.get("http") or {}).get("method") != "POST":
        return reply(405, {"error": "method_not_allowed"})
    try:
        raw = event.get("body", "")
        if not isinstance(raw, str):
            raise ValueError()
        if len(raw) > MAX_BYTES * 2:
            return reply(413, {"error": "body_too_large"})
        body = base64.b64decode(raw, validate=True) if event.get("isBase64Encoded") else raw.encode("utf-8")
        if len(body) > MAX_BYTES:
            return reply(413, {"error": "body_too_large"})
        payload = json.loads(body)
        if not isinstance(payload, dict):
            raise ValueError()
        if not payload or payload == {"action": "test"}:
            # No SDK client or model call is made for this path.
            return reply(200, {"answer": "Lambdaとの接続に成功しました。", "is_sample": True, "ai_enabled": enabled()})
        question = payload.get("question")
        code = payload.get("code", "")
        if code is None:
            code = ""
        if not isinstance(question, str) or not question.strip() or len(question) > 4000:
            raise ValueError()
        if not isinstance(code, str) or len(code) > 20000:
            raise ValueError()
    except (ValueError, UnicodeError, binascii.Error):
        return reply(400, {"error": "invalid_request"})
    if not enabled():
        return reply(503, {"error": "ai_disabled"})
    if context.get_remaining_time_in_millis() < 25000:
        return reply(503, {"error": "timeout_configuration"})
    try:
        client = boto3.client("bedrock-agentcore", region_name="ap-northeast-1",
            config=Config(connect_timeout=3, read_timeout=20, retries={"total_max_attempts": 1}))
        # Only question/code are forwarded. Client model, limits, ARN and history
        # fields are discarded. A fresh server-generated session isolates calls.
        response = client.invoke_agent_runtime(
            agentRuntimeArn=runtime_arn(), qualifier="DEFAULT", runtimeSessionId=str(uuid.uuid4()),
            contentType="application/json", accept="application/json",
            payload=json.dumps({"question": question.strip(), "code": code}, ensure_ascii=False).encode("utf-8"))
        stream = response["response"]
        try:
            if response.get("statusCode") != 200 or response.get("contentType", "").split(";")[0] != "application/json":
                raise ValueError()
            raw_result = stream.read(MAX_BYTES + 1)
        finally:
            stream.close()
        if len(raw_result) > MAX_BYTES:
            raise ValueError()
        result = json.loads(raw_result)
        if not isinstance(result, dict) or result.get("model_id") != MODEL_ID:
            raise ValueError()
        answer = result.get("answer")
        if not isinstance(answer, str) or not answer.strip() or len(answer) > 20000:
            raise ValueError()
        return reply(200, {"answer": answer, "model_id": MODEL_ID, "is_sample": False,
            "stop_reason": str(result.get("stop_reason", ""))[:80]})
    except ReadTimeoutError:
        # A timed-out invocation may still be running. Never retry automatically.
        return reply(504, {"error": "upstream_timeout"})
    except ClientError as error:
        if error.response.get("Error", {}).get("Code") == "ThrottlingException":
            return reply(429, {"error": "throttled"})
        return reply(502, {"error": "agent_unavailable"})
    except (BotoCoreError, ValueError, UnicodeError, OSError, KeyError, TypeError):
        return reply(502, {"error": "agent_unavailable"})

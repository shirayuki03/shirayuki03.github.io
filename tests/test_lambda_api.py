"""No AWS calls: handler boundary and single-invocation tests with a mocked SDK."""
import copy
import importlib.util
import io
import json
import os
from pathlib import Path
import unittest
from unittest.mock import patch

HAS_BOTO3 = importlib.util.find_spec("boto3") is not None


@unittest.skipUnless(HAS_BOTO3, "Install backend/agentcore/requirements.txt for Lambda tests")
class LambdaTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        spec = importlib.util.spec_from_file_location("trial_lambda", Path(__file__).resolve().parents[1] / "backend/lambda/lambda_function.py")
        cls.api = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(cls.api)

    def setUp(self):
        self.env = patch.dict(os.environ, {"AI_ENABLED": "true", "ALLOWED_USER_SUB": "test-owner",
            "AGENT_RUNTIME_ARN": "arn:aws:bedrock-agentcore:ap-northeast-1:106452922849:runtime/clambon_ai_agent-test123"})
        self.env.start()
        self.addCleanup(self.env.stop)
        self.mock = patch.object(self.api.boto3, "client")
        self.factory = self.mock.start()
        self.addCleanup(self.mock.stop)
        self.client = self.factory.return_value
        self.context = type("Context", (), {"get_remaining_time_in_millis": lambda _: 30000})()
        self.event = {"routeKey": "POST /ask", "body": json.dumps({"question": "Explain", "code": "print(5)"}),
            "requestContext": {"http": {"method": "POST"}, "authorizer": {"jwt": {"claims": {
                "iss": self.api.ISSUER, "client_id": self.api.CLIENT_ID, "token_use": "access", "scope": "openid email", "sub": "test-owner"}}}}}

    def run_handler(self, event=None):
        result = self.api.lambda_handler(self.event if event is None else event, self.context)
        return result["statusCode"], json.loads(result["body"])

    def success(self):
        self.stream = io.BytesIO(json.dumps({"answer": "5", "model_id": self.api.MODEL_ID, "stop_reason": "end_turn"}).encode())
        self.client.invoke_agent_runtime.return_value = {"response": self.stream, "statusCode": 200, "contentType": "application/json"}

    def test_missing_or_wrong_authorization_never_calls_sdk(self):
        self.assertEqual(self.run_handler({})[0], 401)
        for key in ("iss", "client_id", "token_use", "scope", "sub"):
            event = copy.deepcopy(self.event)
            event["requestContext"]["authorizer"]["jwt"]["claims"][key] = "wrong"
            self.assertIn(self.run_handler(event)[0], (401, 403))
        self.factory.assert_not_called()

    def test_body_sub_cannot_override_authorized_sub(self):
        event = copy.deepcopy(self.event)
        event["requestContext"]["authorizer"]["jwt"]["claims"]["sub"] = "another-user"
        event["body"] = json.dumps({"question": "Explain", "sub": "test-owner"})
        self.assertEqual(self.run_handler(event)[0], 403)
        self.factory.assert_not_called()

    def test_empty_allowlist_denies_all(self):
        os.environ["ALLOWED_USER_SUB"] = ""
        self.assertEqual(self.run_handler()[0], 403)
        self.factory.assert_not_called()

    def test_disabled_or_invalid_runtime_fails_closed(self):
        os.environ["AI_ENABLED"] = "false"
        self.assertEqual(self.run_handler()[0], 503)
        os.environ["AI_ENABLED"] = "true"
        os.environ["AGENT_RUNTIME_ARN"] = "arn:aws:bedrock-agentcore:us-east-1:999999999999:runtime/other"
        self.assertEqual(self.run_handler()[0], 503)
        self.factory.assert_not_called()

    def test_empty_test_request_is_free_of_agent_calls(self):
        self.event["body"] = "{}"
        status, result = self.run_handler()
        self.assertEqual(status, 200)
        self.assertTrue(result["is_sample"])
        self.assertTrue(result["ai_enabled"])
        self.factory.assert_not_called()

    def test_invalid_input_stops_before_sdk(self):
        for body in ("null", "[]", "not-json", '{"question":1}', json.dumps({"question": "x" * 4001}),
                     json.dumps({"question": "x", "code": "y" * 20001})):
            self.event["body"] = body
            self.assertEqual(self.run_handler()[0], 400)
        self.event["body"] = " " * (self.api.MAX_BYTES + 1)
        self.assertEqual(self.run_handler()[0], 413)
        self.factory.assert_not_called()

    def test_one_call_no_retry_filters_client_options_and_closes_response(self):
        self.success()
        self.event["body"] = json.dumps({"question": " Explain ", "code": "print(5)", "maxTokens": 999999, "model_id": "other", "runtimeSessionId": "client-controlled"})
        status, result = self.run_handler()
        self.assertEqual(status, 200)
        self.assertFalse(result["is_sample"])
        self.assertEqual(result["answer"], "5")
        self.client.invoke_agent_runtime.assert_called_once()
        kwargs = self.client.invoke_agent_runtime.call_args.kwargs
        self.assertEqual(json.loads(kwargs["payload"]), {"question": "Explain", "code": "print(5)"})
        self.assertEqual(kwargs["qualifier"], "DEFAULT")
        self.assertEqual(len(kwargs["runtimeSessionId"]), 36)
        self.assertEqual(self.factory.call_args.kwargs["config"].retries, {"total_max_attempts": 1})
        self.assertTrue(self.stream.closed)

    def test_upstream_failure_is_sanitized_and_not_retried(self):
        from botocore.exceptions import ClientError
        self.client.invoke_agent_runtime.side_effect = ClientError({"Error": {"Code": "AccessDeniedException", "Message": "private request data"}}, "InvokeAgentRuntime")
        status, result = self.run_handler()
        self.assertEqual(status, 502)
        self.assertNotIn("private", json.dumps(result))
        self.client.invoke_agent_runtime.assert_called_once()

    def test_response_size_or_wrong_model_rejected(self):
        for content in (b"x" * (self.api.MAX_BYTES + 1), b'{"model_id":"other","answer":"5"}'):
            stream = io.BytesIO(content)
            self.client.invoke_agent_runtime.return_value = {"response": stream, "statusCode": 200, "contentType": "application/json"}
            self.assertEqual(self.run_handler()[0], 502)
            self.assertTrue(stream.closed)


if __name__ == "__main__":
    unittest.main()

# 自分だけが使えるAgentCore接続の準備

ローカルコードの準備段階です。以下のAWS操作は手動で行います。
`backend/agentcore/main.py` とアップロード済みZIPは今回変更していません。

## Lambdaの設定順序

1. AgentCoreの `clambon_ai_agent` の「ランタイムの詳細」からランタイムARNを確認します。
   エンドポイントARN、IAMロールARN、S3 URIとは異なります。
2. Lambda `clambon-ai-api` の実行ロールに、このランタイムを呼び出すためだけの
   `bedrock-agentcore:InvokeAgentRuntime` 許可を追加します。Resourceの値は実際のARNを確認して作ります。
   LambdaにBedrockモデル直接呼び出しやAdministratorAccessの権限は不要です。
3. Lambdaのタイムアウトを **30秒**、メモリを **128 MB** に設定します。
   予約済み同時実行数を **1** にします。プロビジョニングされた同時実行は設定しません。
4. 環境変数を設定します。

| キー | 値 |
| --- | --- |
| `ALLOWED_USER_SUB` | `27a49a08-d0a1-707a-3e3d-6ae97a055296` |
| `AGENT_RUNTIME_ARN` | 手順1で取得したランタイムARN |
| `AI_ENABLED` | まず `false` |

5. `backend/lambda/lambda_function.py` をLambdaの `lambda_function.py` へ貼り付けてDeployします。
   ハンドラーは `lambda_function.lambda_handler` です。Python 3.13の環境を使います。
   AWS SDKにAgentCoreクライアントがない場合は依存パッケージ付きZIPが必要です。
6. ローカルPlaygroundからログイン・接続テストをします。許可した自分のアカウントで固定文が返り、
   AIが無効と表示されることを確認します。許可していないsubは403で拒否されます。
7. 準備後に `AI_ENABLED` を `true` に変更します。Cognitoの認証・API Gatewayの認可スコープ `openid` は維持します。
8. Playgroundで接続テストを再実行すると「AIに質問できます」と表示されます。
   質問は「このコードの出力を短く説明してください」など短いものから試します。

従来のLambdaテストイベント `{}` だけでは401になります。HTTP APIのJWT認証を経由した実際のブラウザ通信で確認します。
任意のbodyやHTTPヘッダーにsubを入れても認可されません。API Gatewayが検証したJWTのclaimsを使用します。
Lambdaの関数URLや別の認証なしトリガーは作成しません。

## 動作と費用に関する制限

- AgentCore呼び出しは1リクエストにつき1回。Lambdaもブラウザも自動再試行しません。
- AgentCore内のNova Lite呼び出しも1回、出力上限512トークンのままです。
- 質問は4,000文字、添付コードは20,000文字、HTTP本文とAgentCore応答はそれぞれ128 KiBまで。
- クライアントが指定したモデル、出力上限、セッションID、過去の会話は転送しません。
- セッションIDはLambdaが毎回生成します。各質問は独立しており、チャット履歴をモデルへ送りません。
- 質問は現在の質問と、チェックした場合のエディタコードだけを送信します。シークレットをコードに含めないでください。
- 回答はHTMLとして解釈せず、テキストとして表示します。生成したコードは自動実行しません。
- 応答待ちがタイムアウトしても、AgentCore側で処理が続く可能性があります。すぐに繰り返し送信しないでください。
- 緊急時はLambdaの `AI_ENABLED=false` に戻すと、その後Lambdaで受け付ける新規質問を止められます。
  進行中の実行や直接のAgentCore呼び出しを停止する設定ではありません。
- 本構成は月額料金のハード上限ではありません。回数を重ねれば、モデル・AgentCore・Lambda・API・ログ等の料金が発生します。
  自分だけの小規模試用を想定しています。一般公開前には永続的な利用回数制限などを追加します。

## 検証

```sh
node --test tests/test_auth.cjs
python3 -m unittest discover -s tests -p test_lambda_api.py
```

Lambdaテストには `backend/agentcore/requirements.txt` のAWS SDK依存パッケージが必要です。
テストはモック通信で、実モデルやAWSサービスを呼び出しません。

公式API仕様:
https://docs.aws.amazon.com/boto3/latest/reference/services/bedrock-agentcore/client/invoke_agent_runtime.html

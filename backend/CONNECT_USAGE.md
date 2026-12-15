# Googleログイン利用者への開放と日次利用枠

目標は、Googleログインした利用者に **1人1日10回・サイト全体で1日100回** のAI質問を許可することです。日本時間の午前0時に切り替わります。この文書の操作は利用者がAWSコンソールで行います。コードの保存だけではAWSの設定や公開範囲は変わりません。

## 仕組みと利用枠の数え方

- API GatewayのJWT認証は必須のままです。Lambdaは発行者、アプリクライアント、アクセストークン種別、openidスコープとsubを確認します。
- DynamoDBで利用者別とサイト全体のカウンターを1つのトランザクションで更新し、成功した場合だけAgentCoreを1回呼びます。カウンターの失敗や競合時にはAIを呼ばず、再試行もしません。
- 回数は回答の成功数ではなく、AI呼び出し前に確保した送信枠です。確保後のタイムアウトやエラーでも返却しません。結果が不明な処理を繰り返すことを避けるためです。
- 接続テストの空JSON、入力エラー、認証エラー、上限超過は枠を増やしません。接続テストはDynamoDBへの接続確認にはなりません。
- カウンターは日本時間の日付ごとに別キーになります。TTLは古いデータの掃除専用で、日付のリセットには使いません。
- 利用者キーにはCognitoのsubのSHA-256ハッシュを使い、メールアドレス・質問・コードは保存しません。同じGoogleアカウントのCognito利用者単位で数えます。別アカウントは別枠です。
- 画面の再読み込みやログアウトでサーバーのカウンターは消えません。上限到達後は画面にも理由を表示します。

これは金額のハード上限ではありません。AIに到達しないリクエストもAPI Gateway・Lambda・DynamoDBの料金が発生する場合があります。予算メール、出力512トークン、予約済み同時実行数1、スロットリングも併用してください。

## 1. DynamoDBテーブルを作成

1. AWSコンソールのリージョンを **アジアパシフィック（東京）** にします。
2. DynamoDB → テーブル → テーブルの作成を開きます。
3. テーブル名を `clambon-ai-usage` にします。
4. パーティションキーを `pk`、型を **文字列** にします。ソートキーは追加しません。
5. キャパシティーモードを **オンデマンド** にします。追加のインデックスは不要です。
6. 作成後、ステータスがアクティブになるまで待ちます。
7. テーブルのTTL設定を有効にし、属性名を `expires_at` にします。コードが秒単位の有効期限を書き込みます。TTLの反映や削除には時間がかかっても利用枠のリセットに影響しません。

## 2. Lambda実行ロールへ権限を追加

Lambda `clambon-ai-api` → 設定 → アクセス権限 → 実行ロールのリンクを開き、次のインラインポリシーを追加します。名前の例は `CountClambonDailyUsage` です。既存のAgentCore呼び出し・ログ権限は保持してください。

```json
{
  "Version": "2012-10-17",
  "Statement": [{
    "Effect": "Allow",
    "Action": "dynamodb:UpdateItem",
    "Resource": "arn:aws:dynamodb:ap-northeast-1:106452922849:table/clambon-ai-usage"
  }]
}
```

`TransactWriteItems` 内の更新は `dynamodb:UpdateItem` 権限で許可します。スキャン・削除・他テーブルへの権限は不要です。

## 3. まず本人限定で反映

最初に `AI_ENABLED=false` にして停止し、次をLambdaの環境変数へ追加します。

| 変数 | 値 |
| --- | --- |
| ACCESS_MODE | private |
| USAGE_TABLE | clambon-ai-usage |
| DAILY_USER_LIMIT | 10 |
| DAILY_TOTAL_LIMIT | 100 |

既存の `ALLOWED_USER_SUB`、`AGENT_RUNTIME_ARN` は保持します。`backend/lambda/lambda_function.py` の全内容をLambdaへ反映し、Deployします。AgentCoreのコード変更は不要です。

`ACCESS_MODE` 未設定は `private` と同じです。`public` では正しい利用枠設定がない限りAIを有効にしません。本人限定でも `USAGE_TABLE` を設定するとカウンターが必須になります。

## 4. 本人で動作確認

ここからは少数の実AI呼び出しとAWS料金が発生します。

1. 一時的に `DAILY_USER_LIMIT=1`、`DAILY_TOTAL_LIMIT=2` にし、`AI_ENABLED=true` にします。`ACCESS_MODE=private` のままです。
2. Googleログイン、接続テスト、短い質問を1回送信します。既に今日の枠を使用している場合、最初から制限になります。
3. DynamoDBの「項目を探索」で、今日の `USER#日付#ハッシュ` と `GLOBAL#日付` の2項目に `used=1` があることを確認します。通常運用のLambdaには閲覧権限を追加しません。
4. もう1回質問し、HTTP 429の `daily_user_limit` が返り、2項目のusedが増えないことを確認します。
5. 新しい画面コードも反映した環境では、上限メッセージが表示され、質問文が残ることを確認します。
6. 最後に必ず `DAILY_USER_LIMIT=10`、`DAILY_TOTAL_LIMIT=100` に戻します。確認に使用した1回は当日の回数に含まれます。

カウンターが使えない場合は503となり、AIは呼びません。テーブル名・東京リージョン・実行ロールの権限を確認します。競合による503の場合も、少し時間を置いて手動で操作します。

ローカルのモックテストはAWSへの実接続を確認するものではありません。全体100回の上限はモックで検証し、実AIを100回呼んで試す必要はありません。

## 5. 画面の公開と一般利用への切り替え

1. 新しい画面コードを通常のブランチ・PRでレビューし、GitHub Pagesへ反映します。
2. Google Auth Platformの「対象」で公開ステータスを確認し、一般のGoogleアカウントで利用するための本番公開設定を行います。Google側のテストユーザー設定だけをAPIのアクセス制限として扱わないでください。
3. 本人限定でのカウンター確認が終わってから、Lambdaの `ACCESS_MODE` を `public` にします。`AI_ENABLED=true`、日次枠10/100、JWT認証、同時実行数1を確認します。
4. 別のGoogleアカウントでログインでき、質問できることを確認します。サイト全体の枠は本人を含む全利用者で共有します。
5. 停止するときは `AI_ENABLED=false`。本人だけに戻す場合は `ACCESS_MODE=private` とし、既存の `ALLOWED_USER_SUB` を保持します。

Google側の公開・認証画面とLambdaの公開範囲は別の設定です。この変更ではCognitoのコールバックURL、Googleクライアントシークレット、API GatewayのJWT設定を変更する必要はありません。

## 参考

ローカル検証: 認証・画面テスト24件とLambdaモックテスト16件が成功しました。利用者別・全体の上限、40件の並行確保、JSTの日付切り替え、DynamoDB障害時の停止、上流エラー後の枠維持、画面の制限表示を含みます。構文チェックと差分チェックも成功しています。Lambdaテスト用のローカルSDKはboto3 1.42.97で、AWSの実環境確認は手順4で行います。実AI呼び出し、AWS設定変更、pushはこのローカル検証では行っていません。

- [DynamoDBトランザクション](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/transaction-apis.html)
- [トランザクションのIAM権限](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/transaction-apis-iam.html)
- [DynamoDB TTL](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/TTL.html)

# Googleログインと固定文による接続テスト

この段階では `feature/ai-palette` のローカルコードにログイン機能を追加しています。
AWS設定の変更、GitHubへのpush、サイトの公開は行っていません。
「接続テスト」はAPIへ空のJSONを送り、AgentCoreやモデルを呼び出しません。
実AIの接続準備をするまでは、Lambdaは従来の固定文のまま使えます。その場合、質問の送信ボタンは無効です。
実AIを有効にする次の手順は [CONNECT_AGENT.md](CONNECT_AGENT.md) を参照してください。

## API Gatewayの認証（手動）

1. 東京リージョンのHTTP API `clambon-ai-api` を開きます。
2. 「認可」からJWTオーソライザーを作成します。
   - 名前: `clambon-cognito`
   - IDソース: `$request.header.Authorization`
   - 発行者: Cognitoの「概要」にあるOpenID Connect設定URLから `/.well-known/openid-configuration` を取り除いたURL。
     `https://cognito-idp.ap-northeast-1.amazonaws.com/` に大文字小文字を保持したユーザープールIDが続きます。
     ログイン画面用の `auth.ap-northeast-1.amazoncognito.com` ドメインとは異なります。
   - 対象者（Audience）: `63239cncb69bm2s0rm3iq8jba4`
3. `POST /ask` へこのオーソライザーをアタッチします。
4. このルートの認可スコープに `openid` を設定します。
   アクセストークンのscopeを必須にし、IDトークンでの呼び出しを避けます。
5. 保存し、`$default` ステージの自動デプロイを確認します。

トークンなしで次を実行し、`401`になることを確認します。設定前の固定文が返る場合、ルートの認証が未適用です。

```sh
curl -i -X POST \
  'https://6p4dgkcc9g.execute-api.ap-northeast-1.amazonaws.com/ask' \
  -H 'Content-Type: application/json' -d '{}'
```

## API GatewayのCORS（手動）

「CORS」で次を設定して保存します。各入力後「追加」がある場合は押して値を確定します。

| 項目 | 値 |
| --- | --- |
| 許可するオリジン | `https://clambon.net` |
| 許可するメソッド | `POST`, `OPTIONS` |
| 許可するヘッダー | `authorization`, `content-type` |
| 認証情報の許可（Allow credentials） | オフ |

ローカルで確認する場合は `http://localhost:8765` を許可するオリジンへ追加します。
オリジンにはパスや末尾の `/` を付けません。
HTTP APIのCORS処理がOPTIONSへ応答するため、この構成（明示的な `POST /ask` ルートのみ）ではOPTIONSルートの作成は不要です。
CORSはブラウザの読み取り許可であり、利用者の認証や料金上限の仕組みではありません。

## ローカル確認

1. Cognitoアプリ `clambon-playground` の許可されたコールバックURLとサインアウトURLに、それぞれ
   `http://localhost:8765/playground.html` を追加します。既存の本番URLも残します。
   Google側のリダイレクトURIはCognitoの `/oauth2/idpresponse` のままです。
2. プロジェクトのフォルダで実行します。

```sh
python3 -m http.server 8765 --bind 127.0.0.1
```

3. ブラウザで `http://localhost:8765/playground.html` を開きます。
4. AIパレットの「Googleでログイン」から開始します。AWSのログインページ表示ボタンから開始すると、
   Playgroundが生成したstate/PKCE情報がないため拒否されます。
5. 戻ったら「ログイン済み」を確認します。編集コード・質問の下書きも確認します。
6. 「接続テスト」を押し、Lambdaの固定文が表示されることを確認します。
   旧固定文Lambdaの段階では「AIはまだ無効です」と出ます。質問送信は実AI用Lambdaの有効化後に可能になります。
7. 「ログアウト」を押し、戻った後にテストボタンが無効になることを確認します。

公開サイトで使うには、確認した変更をGitHub Pagesへ別途反映する必要があります。
この手順だけでは公開サイトのJavaScriptは更新されません。

## 認証情報の扱いと制約

- クライアントID、Cognitoドメイン、API URLは公開設定値です。GoogleシークレットはCognitoにのみ登録し、このリポジトリには保存しません。
- 認可コード + PKCE（S256）と一度限りのstateを使用します。stateは10分で期限切れになります。
- アクセストークンは同じタブのsessionStorageへ保存します。IDトークンとリフレッシュトークンは利用・保存しません。
- 表示用のメールアドレスはCognitoのuserInfoから取得します。バックエンドのアクセス許可はAPI Gatewayで検証します。
- タブを閉じるかトークンの期限が切れた場合は、ログインをやり直します。ログアウトはGoogleアカウント全体からのログアウトではありません。
- 認証用クエリは処理時にURLから除去します。コード・トークンや生の認証エラーは画面やログへ表示しません。
- Googleの基本ログインスコープでは、テストユーザー一覧だけを厳密な利用者制限として扱わないでください。
  実AIをつなぐ前に、Lambdaで許可するCognitoユーザーのsubを制限するなどのサーバー側対策が必要です。
- JWT認証と毎秒のスロットリングだけでは、月額の支出上限は保証されません。

## 自動確認

```sh
node --check clambon-auth.js
node --check app.js
node --test tests/test_auth.cjs
python3 -m unittest discover -s tests
```

認証テストはモック通信のみで、実際のGoogle/AWSを呼び出しません。

公式資料:
- https://docs.aws.amazon.com/cognito/latest/developerguide/authorization-endpoint.html
- https://docs.aws.amazon.com/cognito/latest/developerguide/token-endpoint.html
- https://docs.aws.amazon.com/apigateway/latest/developerguide/http-api-jwt-authorizer.html
- https://docs.aws.amazon.com/apigateway/latest/developerguide/http-api-cors.html

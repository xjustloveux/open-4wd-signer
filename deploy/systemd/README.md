# 以 systemd 執行治理簽署工具

適用於不使用 Kubernetes 的單機部署。程式是主 repo `open-4wd` 打包出的 `dist/governance-signer/`
（`main.mjs`、`node_modules/`、`build-info.json`、授權檔），主機需要 Node.js 24。

## 取得打包產物

優先從已發布的映像取出，與容器部署跑的是同一份產物（以 digest 引用）：

```sh
cid="$(docker create ghcr.io/<owner>/open-4wd-governance-signer@sha256:<digest>)"
docker cp "$cid:/app/." ./open4wd-signer-dist/
docker rm "$cid"
```

或在主 repo 的指定 commit 執行 `pnpm build:signer`。兩種方式都要核對 `build-info.json` 的
`commit`、`mainSha256` 與 `ruleEpochs`。`node_modules/classic-level/prebuilds/` 內含 linux-x64 glibc 與
musl、linux-arm64 等 prebuild，不需要在主機上編譯。

## 安裝

```sh
sudo useradd --system --no-create-home --shell /usr/sbin/nologin open4wd-signer
sudo install -d -o root -g root -m 0755 /opt/open4wd-signer
sudo cp -R ./open4wd-signer-dist/. /opt/open4wd-signer/
sudo install -d -o root -g open4wd-signer -m 0750 /etc/open4wd-signer
sudo install -o root -g open4wd-signer -m 0640 signer.env.example /etc/open4wd-signer/signer.env
# 金鑰檔：在離線機器以 `governance-signer keygen --out` 產生後搬來；擁有者須是服務帳號、權限 0400，
# 群組或其他人可讀時工具拒絕啟動。
sudo install -o open4wd-signer -g open4wd-signer -m 0400 governance.key /etc/open4wd-signer/governance.key
sudo install -m 0644 open4wd-governance-signer.service /etc/systemd/system/
sudo systemctl daemon-reload
```

編輯 `/etc/open4wd-signer/signer.env`（`OPEN4WD_PROFILE`、`SIGNER_BOOTSTRAP`）後，先做離線檢查再啟動：

```sh
sudo -u open4wd-signer sh -c 'set -a; . /etc/open4wd-signer/signer.env; set +a; exec node /opt/open4wd-signer/main.mjs check --storage-self-test'
sudo systemctl enable --now open4wd-governance-signer
curl -s http://127.0.0.1:9475/status
```

## 管理指令

`clear-halt`、`release-lock`、`config-export`、`config-update` 與 `run` 共用資料目錄與 `instance.lock`，
必須先 `sudo systemctl stop open4wd-governance-signer`，以服務帳號與同一份環境變數執行（同上面 check 的 sh -c 寫法），完成後再
`start`。`release-lock` 與 `config-update` 之後一定要重新啟動 `run`。細節與殘餘風險見 repo 根的 README。

## 鏈重生後的新鏈

部署值帶 `initialCheckpointProof`（鏈重生後的新鏈）時，工具需要同一份來源檢查點證明的 bundle 檔；`run`、`check`、
`release-lock`、`config-export`、`config-update` 每次執行都讀入並驗證它。bundle 是公開資料、不含秘密。部署值沒有
`initialCheckpointProof` 時不要設定 `SIGNER_INITIAL_CHECKPOINT_BUNDLE_FILE`，設定了這幾個指令會以退出碼 3 結束。

1. 放置 bundle 檔，權限要讓服務帳號讀得到：

   ```sh
   sudo install -o root -g open4wd-signer -m 0640 initial-checkpoint-bundle.json /etc/open4wd-signer/initial-checkpoint-bundle.json
   ```

   單元檔已把 `/etc/open4wd-signer` 列為唯讀路徑。單元檔設有 `ProtectHome` 與 `PrivateTmp`，放在 `/home`、`/root` 或
   `/tmp` 之下的檔案服務讀不到。

2. 在 `/etc/open4wd-signer/signer.env` 取消 `SIGNER_INITIAL_CHECKPOINT_BUNDLE_FILE` 那一行的註解。常駐服務與手動執行的
   管理指令讀同一份 `signer.env`，使用同一個設定。
3. 使用全新的資料目錄，來源鏈的資料目錄保留。先停服務，再把來源鏈的資料目錄移到別的名稱；服務啟動時 systemd 會重新建立
   `/var/lib/open4wd-signer`：

   ```sh
   sudo systemctl stop open4wd-governance-signer
   sudo mv /var/lib/open4wd-signer /var/lib/open4wd-signer.source-chain
   ```

4. 以上面「安裝」一節的寫法執行 `check`：它驗完整份 bundle 與部署值的對應，不寫入資料目錄。
5. 新鏈的第一個簽署工具第一次啟動時在 `run` 後加上 `--allow-genesis-start`。這個參數沒有環境變數，以 drop-in 暫時覆寫
   `ExecStart`（`sudo systemctl edit open4wd-governance-signer`）：

   ```ini
   [Service]
   ExecStart=
   ExecStart=/usr/bin/node /opt/open4wd-signer/main.mjs run --allow-genesis-start
   ```

   啟動後確認記錄有 `genesis-start`、`/status` 的 `ledgerStart` 為 `{kind: 'genesis', unconfirmed: true}`，隨即刪除這個
   drop-in、`sudo systemctl daemon-reload` 並重啟服務。參數留著時，下一次啟動以退出碼 3 結束，systemd 不會自動重啟。

6. 新鏈上已有節點回答檢查點查詢之後，其餘簽署工具與之後的重啟、`resync`、資料目錄遺失後的恢復都以一般的 `run` 由對等節點
   同步；bundle 的設定保持不變。

讀入與驗證 bundle 期間，行程的記憶體用量是檔案大小的數倍（43 到 128 MiB 的檔案實測約 2.8 倍；更大的檔案沒有量過）。
單元檔沒有設定記憶體上限；部署前以 bundle 檔的實際大小估算主機的可用記憶體是否足夠，並以 `check` 實際跑過一次。
其餘說明見 repo 根的 README「鏈重生後的新鏈」。

## 單元檔的取捨

- `RestartPreventExitStatus=2 3 5`：用法、設定錯誤或前置條件不符（例如另一實例持有鎖）重啟也不會好。
- halt 不會讓行程結束（健康端點持續回報 `halted:<reason>`），因此 systemd 不會把 halt 當成失敗重啟；
  要以 `/readyz` 或 `/status` 監控。
- 沒有 `ListenStream`、沒有開放埠：工具只外連，健康端點只綁 127.0.0.1。

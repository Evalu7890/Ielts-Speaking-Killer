# Vercel 部署

使用 FastAPI 作为 Vercel 入口。账号、练习记录、录音和练习进度保存在 PostgreSQL；本地运行仍使用 SQLite。

1. 在 Vercel 导入包含 `app.py`、`requirements.txt` 和 `vercel.json` 的 GitHub 版本，或通过 Vercel CLI 关联此目录。
2. 在项目的 Storage 中连接 PostgreSQL（例如 Neon），并确保 Production 环境有 `DATABASE_URL` 或 `POSTGRES_URL`。选择符合项目用量的套餐。
3. 在 Vercel 的 Production 环境变量中设置 `IELTS_MODEL_SETTINGS_KEY`。用 `python -c "from cryptography.fernet import Fernet; print(Fernet.generate_key().decode())"` 在本地生成此密钥。保留同一密钥，供后续部署读取已保存的个人模型设置。
4. 如需启用网站默认评分模型，在 Production 环境设置 `OPENAI_API_KEY`、`OPENAI_BASE_URL` 和 `OPENAI_AUDIO_MODEL`。可通过 `OWNER_AI_USER_LIMIT` 和 `OWNER_AI_DAILY_LIMIT` 调整每个账号每天和全站每天可调用默认模型的次数，默认分别为 5 和 30。个人 API 由各账号提供。模型服务独立计费，免费用量限制可在模型服务商处设置。
5. 部署生产版本。打开 Vercel 显示的生产网址，检查注册、登录、长录音回放及评分。如果使用自定义域名，将其完整 HTTPS 地址配置为 `PUBLIC_ORIGIN`。

如果要保留旧数据，先用 SQLite 的备份功能生成一致的副本，再在本地安装 `pip install -r requirements.txt`，执行 `python scripts/migrate_accounts.py <SQLite备份路径>`。脚本会提示输入云端数据库连接串，复制账号、记录和录音。导入后的账号需要重新登录。数据库副本和实际的环境变量只留在私有位置。

云端读题使用访问者浏览器支持的声音。Windows 本机语音仅在 Windows 本地运行时可用。

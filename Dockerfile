FROM python:3.12-slim
ENV PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1 APP_HOST=0.0.0.0 PORT=8765 IELTS_DATABASE_PATH=/var/lib/speaking/speaking.sqlite3
WORKDIR /app
RUN groupadd --gid 10001 speaking && useradd --uid 10001 --gid speaking --no-create-home speaking && mkdir -p /var/lib/speaking && chown speaking:speaking /var/lib/speaking
COPY agent.py accounts.py client_models.py mock_exam.py native_speech.py server.py ./
COPY ["口语评分标准.md", "/app/口语评分标准.md"]
COPY data/question-bank.json ./data/question-bank.json
COPY prompts ./prompts
COPY web ./web
USER speaking
EXPOSE 8765
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8765/api/health', timeout=4).read()"
CMD ["python", "server.py"]

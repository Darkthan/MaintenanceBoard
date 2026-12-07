FROM python:3.13-slim
WORKDIR /app
COPY collect.py .
USER 65534:65534
ENTRYPOINT ["python", "/app/collect.py"]

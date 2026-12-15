FROM python:3.13-slim
WORKDIR /app
ENV PYTHONUNBUFFERED=1 DATABASE_PATH=/app/data/albums.db
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY albumsbot ./albumsbot
COPY webapp ./webapp
VOLUME /app/data
EXPOSE 8080
CMD ["python", "-m", "albumsbot.main"]

FROM python:3.12-slim

WORKDIR /app

# Install backend dependencies via pip from requirements.txt.
COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt

# Copy backend application code into the image.
COPY app ./app

EXPOSE 8000

# Run the FastAPI app with Uvicorn bound to all interfaces.
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000"]

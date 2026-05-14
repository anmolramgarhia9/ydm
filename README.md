# YMD — High-Performance Video Extraction Engine

YMD is a professional-grade web application designed for high-speed concurrent video and audio extraction from YouTube. Built with a modern Brutalist aesthetic, it features a robust background processing architecture and real-time history synchronization.

## 🚀 Features

- **Concurrent Processing**: Supports up to 16 parallel downloads (system optimized).
- **Format Flexibility**: Extract high-quality MP4 video or crystal-clear MP3 audio.
- **Advanced History**: Comprehensive dashboard to track, filter, and manage your extraction history.
- **Robust Auth**: 
  - Secure Email/Password registration.
  - One-click Google OAuth 2.0 integration.
  - JWT-based session management with secure HTTP-only cookies.
- **Modern UI**: Dark-mode optimized, high-fidelity Brutalist interface built with Tailwind CSS and Vanilla JS.
- **Background Engine**: Powered by Celery and Redis for reliable asynchronous task execution.

## 🛠️ Technology Stack

- **Backend**: Django 5.0, Django REST Framework
- **Frontend**: Vanilla JS, HTML5, CSS3 (Tailwind CSS)
- **Task Queue**: Celery + Redis
- **Database**: PostgreSQL 16
- **Containerization**: Docker & Docker Compose
- **Media Engine**: yt-dlp

## 📦 Setup & Installation

### Prerequisites
- Docker & Docker Compose installed on your machine.

### Quick Start
1. **Clone the repository**:
   ```bash
   git clone <repository-url>
   cd ydm
   ```

2. **Configure Environment**:
   Create a `.env` file in the `core/` directory and add your credentials:
   ```env
   # Email Configuration (for verification links)
   EMAIL_HOST_USER=your-email@gmail.com
   EMAIL_HOST_PASSWORD=your-16-char-app-password

   # YouTube API (optional for advanced features)
   YOUTUBE_API_KEY=your-api-key
   ```

3. **Launch the System**:
   ```bash
   docker-compose up -d --build
   ```

4. **Access the App**:
   - Web UI: [http://localhost:8000](http://localhost:8000)
   - Admin Panel: [http://localhost:8000/admin](http://localhost:8000/admin)

## 📊 Monitoring & Logs

### View Web Server Logs
Monitor API requests and server performance:
```bash
docker logs -f ydm_web
```

### View Extraction Engine Logs
Monitor download progress and engine status:
```bash
docker logs -f ydm_celery
```

### View Database Logs
```bash
docker logs -f ydm_postgres
```

## 🛠️ Maintenance

### Clearing the Database
To clear all data and start fresh:
```bash
docker exec ydm_web python manage.py shell -c "from django.contrib.auth import get_user_model; get_user_model().objects.all().delete()"
```

### Restarting Services
```bash
docker-compose restart
```

---
**System v2.4** // Build 9021

// history.js - YouTube Downloader History Page
// Version: 3.0 - Light Dashboard Mode

const API_BASE_URL = '';
const API_ENDPOINT = '/api/downloads/list/';

let currentPage = 1;
let currentStatus = null;
let currentFormat = null;
const itemsPerPage = 10;

function getCsrfToken() {
    let cookieValue = null;
    if (document.cookie && document.cookie !== '') {
        const cookies = document.cookie.split(';');
        for (let i = 0; i < cookies.length; i++) {
            const cookie = cookies[i].trim();
            if (cookie.substring(0, 'csrftoken'.length + 1) === ('csrftoken' + '=')) {
                cookieValue = decodeURIComponent(cookie.substring('csrftoken'.length + 1));
                break;
            }
        }
    }
    return cookieValue;
}

async function authenticatedFetch(url, options) {
    options = options || {};
    
    // Attempt to get CSRF token
    let csrfToken = getCsrfToken();
    if (!csrfToken) {
        // Fallback: fetch from API if not in cookies
        try {
            const csrfResponse = await fetch('/api/accounts/csrf-token/', { credentials: 'include' });
            if (csrfResponse.ok) {
                const csrfData = await csrfResponse.json();
                csrfToken = csrfData.csrfToken || csrfData.csrf_token;
            }
        } catch (e) {
            console.warn('Could not fetch CSRF token:', e);
        }
    }

    const defaultOptions = {
        credentials: 'include',
        headers: { 
            'Content-Type': 'application/json',
            ...(csrfToken && { 'X-CSRFToken': csrfToken })
        }
    };

    const fetchOptions = {
        method: options.method || 'GET',
        credentials: defaultOptions.credentials,
        headers: Object.assign({}, defaultOptions.headers, options.headers || {}),
        body: options.body || undefined,
        cache: 'no-store'
    };

    try {
        const response = await fetch(url, fetchOptions);
        if (response.status === 401) {
            console.log('Authentication failed - redirecting to login');
            window.location.href = '/login/';
            return null;
        }
        return response;
    } catch (error) {
        console.error('Fetch error:', error);
        throw error;
    }
}

document.addEventListener('DOMContentLoaded', function () {
    console.log('History page loaded - v3.0');
    initializeEventListeners();
    loadDownloads();
});

function initializeEventListeners() {
    document.querySelectorAll('[data-filter]').forEach(function (button) {
        button.addEventListener('click', handleFilterClick);
    });

    const clearBtn = document.querySelector('[data-action="clear-history"]');
    if (clearBtn) {
        clearBtn.addEventListener('click', handleClearHistory);
    }

    const refreshBtn = document.querySelector('[data-action="refresh"]');
    if (refreshBtn) {
        refreshBtn.addEventListener('click', function () {
            console.log('Manual refresh triggered');
            loadDownloads();
            showSuccess('Downloads refreshed');
        });
    }
}

function handleFilterClick(e) {
    const button = e.currentTarget;
    const filter = button.getAttribute('data-filter');

    document.querySelectorAll('[data-filter]').forEach(function (btn) {
        btn.classList.remove('bg-gray-900', 'text-white', 'border-transparent', 'hover:bg-black');
        btn.classList.add('bg-gray-50', 'text-gray-700', 'border-gray-200', 'hover:bg-gray-100');
    });

    button.classList.remove('bg-gray-50', 'text-gray-700', 'border-gray-200', 'hover:bg-gray-100');
    button.classList.add('bg-gray-900', 'text-white', 'border-transparent', 'hover:bg-black');

    currentPage = 1;

    if (filter === 'all') {
        currentStatus = null;
        currentFormat = null;
    } else if (filter === 'videos') {
        currentFormat = 'mp4';
        currentStatus = null;
    } else if (filter === 'audio') {
        currentFormat = 'mp3';
        currentStatus = null;
    } else if (filter === 'completed') {
        currentStatus = 'completed';
        currentFormat = null;
    } else {
        currentStatus = null;
        currentFormat = null;
    }

    loadDownloads();
}

async function loadDownloads() {
    try {
        showLoading();

        const params = new URLSearchParams({ page: currentPage, limit: itemsPerPage });
        if (currentStatus) params.append('status', currentStatus);
        if (currentFormat) params.append('format_filter', currentFormat);

        const url = API_ENDPOINT + '?' + params.toString();
        const response = await authenticatedFetch(url);

        if (!response) throw new Error('Authentication failed');
        if (!response.ok) throw new Error('HTTP error status: ' + response.status);

        const data = await response.json();

        updateStatistics(data);
        renderDownloads(data.downloads);
        renderPagination(data);
        hideLoading();

    } catch (error) {
        console.error('Error loading downloads:', error);
        showError('Failed to load downloads');
        hideLoading();
    }
}

function updateStatistics(data) {
    const totalElement = document.querySelector('[data-stat="total-downloads"]');
    if (totalElement) totalElement.textContent = data.total_downloads || 0;

    const monthElement = document.querySelector('[data-stat="downloads-month"]');
    if (monthElement) monthElement.textContent = data.downloads_this_month || 0;

    const storageElement = document.querySelector('[data-stat="storage-used"]');
    if (storageElement) storageElement.textContent = data.storage_used || '0B';
}

function renderDownloads(downloads) {
    const container = document.querySelector('[data-downloads-list]');
    if (!container) {
        console.error('Downloads container not found');
        return;
    }

    if (!downloads || downloads.length === 0) {
        container.innerHTML = '<div class="text-center py-16"><div class="w-16 h-16 bg-gray-50 border border-gray-100 rounded-full flex items-center justify-center mx-auto mb-4"><span class="material-symbols-outlined text-4xl text-gray-300">download</span></div><p class="text-lg font-bold text-gray-900">No downloads found</p><p class="text-sm text-gray-500 mt-1">Start downloading your favorite videos!</p></div>';
        return;
    }

    container.innerHTML = downloads.map(createDownloadCard).join('');
    attachDownloadActions();
}

function createDownloadCard(download) {
    const thumbnail = download.thumbnail || getDefaultThumbnail(download.format);
    const statusBadge = getStatusBadge(download.status);
    const formatIcon = getFormatIcon(download.format);
    const title = escapeHtml(download.title);
    const channelName = escapeHtml(download.channel_name);
    const url = escapeHtml(download.url);

    let html = '<div class="history-card hover:-translate-y-0.5" data-download-id="' + download.id + '">';
    html += '<div class="p-5"><div class="flex flex-col md:flex-row gap-5">';
    html += '<div class="shrink-0"><div class="w-[220px] aspect-video bg-gray-100 rounded-lg border border-gray-200 relative overflow-hidden group">';
    html += '<img alt="' + title + '" class="w-full h-full object-cover" src="' + thumbnail + '" onerror="this.src=\'' + getDefaultThumbnail(download.format) + '\'" />';

    if (download.status === 'downloading') {
        html += '<div class="absolute inset-0 bg-black/70 flex items-center justify-center"><div class="text-white text-center">';
        html += '<p class="text-2xl font-black">' + download.progress + '%</p><p class="text-xs font-bold">Downloading...</p></div></div>';
    } else if (download.duration && download.duration !== '0:00') {
        html += '<span class="absolute bottom-1.5 right-1.5 px-1.5 py-0.5 bg-black/80 text-white text-[10px] font-bold rounded">' + download.duration + '</span>';
    }

    html += formatIcon + '</div></div>';
    html += '<div class="flex-grow flex flex-col justify-between pt-1"><div>';
    html += '<h3 class="text-lg font-bold leading-tight mb-2 text-gray-900 line-clamp-2" title="' + title + '">' + title + '</h3>';
    
    html += '<div class="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-gray-500 font-medium mb-3">';
    if (channelName) {
        html += '<span class="flex items-center gap-1.5"><span class="w-4 h-4 bg-gray-200 rounded-full overflow-hidden shrink-0"><img src="https://ui-avatars.com/api/?name=' + encodeURIComponent(channelName) + '&background=random" class="w-full h-full" alt="" /></span>' + channelName + '</span>';
        html += '<span class="w-1 h-1 bg-gray-300 rounded-full"></span>';
    }
    
    html += '<span class="uppercase text-[10px] font-bold bg-gray-100 text-gray-700 px-2 py-0.5 rounded border border-gray-200">' + download.format_quality + '</span>';
    html += '<span class="w-1 h-1 bg-gray-300 rounded-full"></span>';
    html += statusBadge;
    html += '</div>';

    html += '<div class="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-gray-400">';
    if (download.file_size && download.file_size !== '0B') html += '<span>' + download.file_size + '</span>';
    if (download.file_size !== '0B' && download.formatted_date) html += '<span class="w-1 h-1 bg-gray-200 rounded-full"></span>';
    if (download.formatted_date) html += '<span>Downloaded ' + download.formatted_date + '</span>';
    html += '</div>';

    if (download.error) {
        html += '<div class="mt-3 p-2 bg-red-50 border border-red-100 rounded-lg">';
        html += '<p class="text-xs text-red-600 font-medium">' + escapeHtml(download.error) + '</p></div>';
    }

    html += '</div><div class="flex gap-2 mt-4">';

    if (download.status === 'completed' && download.file_url) {
        html += '<a href="' + download.file_url + '" download class="px-4 py-2 bg-gray-50 hover:bg-gray-100 border border-gray-200 text-gray-900 rounded-lg text-xs font-bold transition-colors flex items-center gap-1.5 shadow-sm">';
        html += '<span class="material-symbols-outlined text-[16px]">download</span> Save File</a>';
    }

    if (download.status === 'failed') {
        html += '<button data-action="redownload" data-url="' + url + '" data-format="' + download.format + '" class="px-4 py-2 bg-gray-50 hover:bg-gray-100 border border-gray-200 text-gray-900 rounded-lg text-xs font-bold transition-colors flex items-center gap-1.5 shadow-sm">';
        html += '<span class="material-symbols-outlined text-[16px]">refresh</span> Retry</button>';
    }

    html += '<a href="' + download.url + '" target="_blank" rel="noopener noreferrer" class="px-4 py-2 bg-white hover:bg-gray-50 border border-gray-200 text-gray-600 rounded-lg text-xs font-bold transition-colors flex items-center gap-1.5 shadow-sm">';
    html += '<span class="material-symbols-outlined text-[16px]">open_in_new</span> Source</a>';

    html += '<button data-action="delete" data-id="' + download.id + '" class="px-3 py-2 bg-white hover:bg-red-50 border border-gray-200 hover:border-red-200 text-gray-400 hover:text-red-600 rounded-lg text-xs font-bold transition-colors flex items-center justify-center shadow-sm ml-auto">';
    html += '<span class="material-symbols-outlined text-[16px]">delete</span></button>';

    html += '</div></div></div></div></div>';
    return html;
}

function renderPagination(data) {
    const container = document.querySelector('[data-pagination]');
    if (!container || data.total_pages <= 1) {
        if (container) container.innerHTML = '';
        return;
    }

    let html = '<div class="flex justify-center items-center gap-2">';
    html += '<button ' + (!data.has_previous ? 'disabled' : '') + ' onclick="changePage(' + (currentPage - 1) + ')" class="w-9 h-9 rounded-lg border border-gray-200 flex items-center justify-center transition-colors ' + (!data.has_previous ? 'opacity-50 cursor-not-allowed bg-gray-50 text-gray-400' : 'bg-white text-gray-700 hover:bg-gray-50 shadow-sm') + '"><span class="material-symbols-outlined text-[18px]">chevron_left</span></button>';

    const startPage = Math.max(1, currentPage - 2);
    const endPage = Math.min(data.total_pages, currentPage + 2);

    for (let i = startPage; i <= endPage; i++) {
        const activeClass = i === currentPage ? 'bg-gray-900 text-white border-transparent' : 'bg-white text-gray-700 hover:bg-gray-50 shadow-sm';
        html += '<button onclick="changePage(' + i + ')" class="w-9 h-9 rounded-lg border border-gray-200 font-bold text-sm transition-colors ' + activeClass + '">' + i + '</button>';
    }

    if (endPage < data.total_pages) {
        html += '<span class="px-1 text-gray-400">...</span>';
        html += '<button onclick="changePage(' + data.total_pages + ')" class="w-9 h-9 rounded-lg border border-gray-200 bg-white text-gray-700 hover:bg-gray-50 shadow-sm font-bold text-sm transition-colors">' + data.total_pages + '</button>';
    }

    html += '<button ' + (!data.has_next ? 'disabled' : '') + ' onclick="changePage(' + (currentPage + 1) + ')" class="w-9 h-9 rounded-lg border border-gray-200 flex items-center justify-center transition-colors ' + (!data.has_next ? 'opacity-50 cursor-not-allowed bg-gray-50 text-gray-400' : 'bg-white text-gray-700 hover:bg-gray-50 shadow-sm') + '"><span class="material-symbols-outlined text-[18px]">chevron_right</span></button>';
    html += '</div>';
    container.innerHTML = html;
}

function changePage(page) {
    currentPage = page;
    loadDownloads();
    document.querySelector('.overflow-y-auto').scrollTo({ top: 0, behavior: 'smooth' });
}

function attachDownloadActions() {
    document.querySelectorAll('[data-action="delete"]').forEach(function (btn) {
        btn.addEventListener('click', handleDelete);
    });
    document.querySelectorAll('[data-action="redownload"]').forEach(function (btn) {
        btn.addEventListener('click', handleRedownload);
    });
}

async function handleDelete(e) {
    const downloadId = e.currentTarget.getAttribute('data-id');
    if (!confirm('Are you sure you want to delete this download?')) return;

    try {
        const response = await authenticatedFetch(API_BASE_URL + '/api/downloads/delete/' + downloadId + '/', { method: 'DELETE' });
        if (response && response.ok) {
            showSuccess('Download deleted successfully');
            loadDownloads();
        } else {
            throw new Error('Failed to delete');
        }
    } catch (error) {
        console.error('Error deleting download:', error);
        showError('Failed to delete download');
    }
}

async function handleRedownload(e) {
    const url = e.currentTarget.getAttribute('data-url');
    const format = e.currentTarget.getAttribute('data-format');
    try {
        const response = await authenticatedFetch(API_BASE_URL + '/api/downloads/create/', {
            method: 'POST',
            body: JSON.stringify({ url: url, format: format })
        });
        if (response && response.ok) {
            showSuccess('Download restarted successfully');
            setTimeout(function () { loadDownloads(); }, 1000);
        } else {
            throw new Error('Failed to restart download');
        }
    } catch (error) {
        console.error('Error restarting download:', error);
        showError('Failed to restart download');
    }
}

async function handleClearHistory() {
    if (!confirm('Are you sure you want to clear all history? This cannot be undone.')) return;

    try {
        const response = await authenticatedFetch(API_BASE_URL + '/api/downloads/clear/', { method: 'POST' });
        if (response && response.ok) {
            showSuccess('History cleared successfully');
            loadDownloads();
        } else {
            throw new Error('Failed to clear history');
        }
    } catch (error) {
        console.error('Error clearing history:', error);
        showError('Failed to clear history');
    }
}

function getStatusBadge(status) {
    const badges = {
        'completed': '<span class="text-xs uppercase font-bold text-green-600 flex items-center gap-1"><span class="material-symbols-outlined text-[14px]">check_circle</span> Completed</span>',
        'downloading': '<span class="text-xs uppercase font-bold text-blue-600 flex items-center gap-1"><span class="material-symbols-outlined text-[14px]">cloud_download</span> Downloading</span>',
        'queued': '<span class="text-xs uppercase font-bold text-yellow-600 flex items-center gap-1"><span class="material-symbols-outlined text-[14px]">schedule</span> Queued</span>',
        'failed': '<span class="text-xs uppercase font-bold text-red-600 flex items-center gap-1"><span class="material-symbols-outlined text-[14px]">error</span> Failed</span>'
    };
    return badges[status] || '';
}

function getFormatIcon(format) {
    if (format === 'mp3') {
        return '<div class="absolute inset-0 flex items-center justify-center pointer-events-none"><span class="material-symbols-outlined text-white text-5xl drop-shadow-lg">music_note</span></div>';
    }
    return '';
}

function getDefaultThumbnail(format) {
    if (format === 'mp3') {
        return 'data:image/svg+xml,%3Csvg xmlns="http://www.w3.org/2000/svg" width="180" height="100"%3E%3Crect fill="%23a855f7" width="180" height="100"/%3E%3C/svg%3E';
    }
    return 'data:image/svg+xml,%3Csvg xmlns="http://www.w3.org/2000/svg" width="180" height="100"%3E%3Crect fill="%233b82f6" width="180" height="100"/%3E%3C/svg%3E';
}

function escapeHtml(text) {
    if (!text) return '';
    return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#039;').replace(/\n/g, ' ').replace(/\r/g, ' ');
}

function showLoading() {
    const container = document.querySelector('[data-downloads-list]');
    if (container) {
        container.innerHTML = '<div class="text-center py-12"><div class="inline-block w-10 h-10 border-4 border-gray-100 border-t-gray-900 rounded-full animate-spin"></div><p class="text-sm font-bold mt-4 text-gray-500">Loading downloads...</p></div>';
    }
}

function hideLoading() { }

function showError(message) {
    const toast = document.createElement('div');
    toast.className = 'fixed bottom-4 right-4 bg-red-600 text-white px-5 py-3 rounded-lg shadow-xl z-50 font-bold text-sm flex items-center gap-2 animate-bounce';
    toast.innerHTML = '<span class="material-symbols-outlined">error</span>' + message;
    document.body.appendChild(toast);
    setTimeout(function () { toast.remove(); }, 4000);
}

function showSuccess(message) {
    const toast = document.createElement('div');
    toast.className = 'fixed bottom-4 right-4 bg-gray-900 text-white px-5 py-3 rounded-lg shadow-xl z-50 font-bold text-sm flex items-center gap-2 transition-all';
    toast.innerHTML = '<span class="material-symbols-outlined text-green-400">check_circle</span>' + message;
    document.body.appendChild(toast);
    setTimeout(function () { toast.remove(); }, 4000);
}

window.changePage = changePage;
window.refreshDownloads = function () {
    loadDownloads();
    showSuccess('Downloads refreshed');
};

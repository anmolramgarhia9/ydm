/**
 * Queue Manager - Real-time Download Queue System
 * Handles fetching, displaying, and managing active downloads
 */

class QueueManager {
    constructor() {
        this.queueContainer = null;
        this.queueCountBadge = null;
        this.pollingInterval = null;
        this.isPolling = false;
        this.lastQueueData = null;
        this.POLL_INTERVAL = 2000; // 2 seconds
        this.trackedDownloads = new Map(); // Track downloads for auto-download detection
        this.autoDownloadEnabled = true; // Enable auto-download on completion
    }

    /**
     * Initialize the queue system
     */
    init() {
        // Find DOM elements
        this.queueContainer = document.querySelector('#queue-container');
        this.queueCountBadge = document.querySelector('#queue-count-badge');

        if (!this.queueContainer) {
            console.warn('Queue container not found');
            return;
        }

        // Start polling
        this.startPolling();

        // Handle page visibility (pause when hidden)
        document.addEventListener('visibilitychange', () => {
            if (document.hidden) {
                this.stopPolling();
            } else {
                this.startPolling();
            }
        });

        console.log('✅ Queue Manager initialized');
    }

    /**
     * Start polling for queue updates
     */
    startPolling() {
        if (this.isPolling) return;

        this.isPolling = true;
        this.fetchQueue(); // Immediate first fetch

        this.pollingInterval = setInterval(() => {
            this.fetchQueue();
        }, this.POLL_INTERVAL);

        console.log('🔄 Queue polling started');
    }

    /**
     * Stop polling
     */
    stopPolling() {
        if (this.pollingInterval) {
            clearInterval(this.pollingInterval);
            this.pollingInterval = null;
        }
        this.isPolling = false;
        console.log('⏸️ Queue polling stopped');
    }

    /**
     * Fetch queue data from API
     */
    async fetchQueue() {
        try {
            const response = await fetch('/api/downloads/queue/', {
                method: 'GET',
                credentials: 'same-origin', // Include session cookie
                headers: {
                    'Content-Type': 'application/json',
                }
            });

            if (response.status === 401 || response.status === 403) {
                // Unauthorized - redirect to login
                console.error('❌ Authentication failed');
                window.location.href = '/accounts/login/';
                return;
            }

            if (!response.ok) {
                throw new Error(`HTTP ${response.status}: ${response.statusText}`);
            }

            const data = await response.json();
            this.updateQueue(data);

        } catch (error) {
            console.error('❌ Failed to fetch queue:', error);
            this.showError('Failed to load queue. Retrying...');
        }
    }

    /**
     * Update queue UI with new data
     */
    updateQueue(data) {
        const { count, queue } = data;

        // Update count badge
        if (this.queueCountBadge) {
            this.queueCountBadge.textContent = count;
            this.queueCountBadge.style.display = count > 0 ? 'inline' : 'none';
        }

        // Clear error state
        this.clearError();

        // Check for downloads that disappeared from queue (might be completed)
        this.checkForCompletedDownloads(queue);

        // Track current queue items
        this.updateTrackedDownloads(queue);

        // Render queue items
        if (count === 0) {
            this.renderEmptyState();
        } else {
            this.renderQueueItems(queue);
        }

        // Stop polling if queue is empty and no tracked downloads
        if (count === 0 && this.trackedDownloads.size === 0 && this.lastQueueData && this.lastQueueData.count > 0) {
            console.log('✅ Queue is now empty - stopping polling');
            // Keep polling for 10 more seconds in case new items are added
            setTimeout(() => {
                if (this.lastQueueData && this.lastQueueData.count === 0 && this.trackedDownloads.size === 0) {
                    this.stopPolling();
                }
            }, 10000);
        }

        this.lastQueueData = data;
    }

    /**
     * Track current queue items for completion detection
     */
    updateTrackedDownloads(queue) {
        queue.forEach(item => {
            if (!this.trackedDownloads.has(item.id)) {
                // New item in queue, start tracking
                this.trackedDownloads.set(item.id, {
                    id: item.id,
                    title: item.title || 'Unknown',
                    status: item.status,
                    lastSeen: Date.now()
                });
                console.log(`🔍 Tracking download: ${item.id} - ${item.title}`);
            } else {
                // Update existing tracked item
                const tracked = this.trackedDownloads.get(item.id);
                tracked.status = item.status;
                tracked.lastSeen = Date.now();
                tracked.title = item.title || tracked.title;
            }
        });
    }

    /**
     * Check for downloads that disappeared from queue (completed or failed)
     */
    async checkForCompletedDownloads(currentQueue) {
        if (!this.autoDownloadEnabled) return;

        const currentIds = new Set(currentQueue.map(item => item.id));
        
        // Check each tracked download
        for (const [downloadId, tracked] of this.trackedDownloads.entries()) {
            // If download was in queue but now gone, check its final status
            if (!currentIds.has(downloadId) && 
                (tracked.status === 'downloading' || tracked.status === 'queued')) {
                
                console.log(`🔍 Download ${downloadId} disappeared from queue, checking status...`);
                
                // Fetch the actual status
                await this.checkDownloadStatusAndAutoDownload(downloadId, tracked.title);
                
                // Remove from tracking
                this.trackedDownloads.delete(downloadId);
            }
        }
    }

    /**
     * Check download status and trigger auto-download if completed
     */
    async checkDownloadStatusAndAutoDownload(downloadId, title) {
        // Use shared global Set to prevent duplicate downloads
        if (!window._downloadedFileIds) {
            window._downloadedFileIds = new Set();
        }
        
        // Skip if already downloaded
        if (window._downloadedFileIds.has(downloadId)) {
            console.log(`⏭️ Download ${downloadId} already auto-downloaded, skipping`);
            return;
        }

        try {
            const response = await fetch(`/api/downloads/status/${downloadId}/`, {
                method: 'GET',
                credentials: 'same-origin',
                headers: {
                    'Content-Type': 'application/json',
                }
            });

            if (!response.ok) {
                console.error(`❌ Failed to get status for download ${downloadId}`);
                return;
            }

            const data = await response.json();
            console.log(`📊 Download ${downloadId} final status: ${data.status}`);

            if (data.status === 'completed') {
                console.log(`✅ Download completed: ${title}`);
                
                // Show notification
                this.showSuccess(`Download complete: ${title}`);
                
                // Trigger automatic file download (will check for duplicates internally)
                this.triggerAutoDownload(downloadId, title);
                
            } else if (data.status === 'failed' || data.status === 'error') {
                console.error(`❌ Download ${downloadId} failed:`, data.error);
                this.showError(`Download failed: ${title}`);
            }

        } catch (error) {
            console.error(`❌ Error checking status for download ${downloadId}:`, error);
        }
    }

    /**
     * Trigger automatic file download when download completes
     */
    triggerAutoDownload(id, title) {
        // Use shared global Set to prevent duplicate downloads across scripts
        if (!window._downloadedFileIds) {
            window._downloadedFileIds = new Set();
        }
        
        // Check if already downloaded
        if (window._downloadedFileIds.has(id)) {
            console.log(`⏭️ File ${id} already downloaded, skipping (queue-manager)`);
            return;
        }
        
        // Mark as downloaded immediately to prevent race conditions
        window._downloadedFileIds.add(id);
        
        try {
            console.log(`📥 Auto-downloading file for ID: ${id}`);
            
            // Create hidden link and trigger download
            const link = document.createElement('a');
            link.href = `/api/downloads/file/${id}/`;
            link.style.display = 'none';
            link.download = title || 'download'; // Suggest filename
            document.body.appendChild(link);
            link.click();
            document.body.removeChild(link);
            
            console.log(`✅ Auto-download triggered for: ${title}`);
        } catch (error) {
            console.error('❌ Auto-download failed:', error);
            // Remove from set so user can retry
            window._downloadedFileIds.delete(id);
            this.showError(`Failed to auto-download: ${title}`);
        }
    }

    /**
     * Render queue items
     */
    renderQueueItems(queue) {
        if (!this.queueContainer) return;

        const html = queue.map(item => this.createQueueItemHTML(item)).join('');
        this.queueContainer.innerHTML = html;

        // Attach event listeners
        this.attachEventListeners();
    }

    /**
     * Create HTML for a single queue item
     */
    createQueueItemHTML(item) {
        const {
            id,
            title,
            status,
            progress,
            format,
            quality,
            channel_name,
            duration,
            playlist_state
        } = item;

        // Status text mapping
        const statusMap = {
            'queued': 'Waiting',
            'downloading': 'Downloading',
            'completed': 'Completed',
            'failed': 'Failed'
        };

        const statusText = statusMap[status] || status;
        const isCompleted = status === 'completed';
        const isFailed = status === 'failed';

        // Format badge
        const formatBadge = `${quality.toUpperCase()}${format === 'mp4' && !isNaN(quality) ? 'p' : 'kbps'}`;
        const opacityClass = (isCompleted || isFailed) ? 'opacity-60 hover:opacity-100' : '';
        
        let playlistHtml = '';
        if (playlist_state && Object.keys(playlist_state).length > 0) {
            playlistHtml = `
            <div class="mt-3 pt-3 border-t border-gray-100 flex flex-col gap-2">
                <p class="text-[10px] uppercase font-bold text-gray-400 tracking-wider">Playlist Progress</p>
                <div class="max-h-32 overflow-y-auto custom-scrollbar flex flex-col gap-1 pr-2">
                    ${Object.values(playlist_state).map(v => {
                        let dotColor = v.status === 'completed' ? 'bg-green-500' : 
                                       v.status === 'downloading' ? 'bg-amber-500 animate-pulse' : 
                                       v.status === 'failed' ? 'bg-red-500' : 'bg-gray-300';
                        return `
                        <div class="flex items-center justify-between text-xs py-1.5 px-2 rounded-lg bg-gray-50 border border-gray-100">
                            <span class="truncate w-3/4 text-gray-700 font-medium" title="${this.escapeHtml(v.title)}">${this.escapeHtml(v.title)}</span>
                            <span class="flex items-center gap-1.5 text-gray-500 text-[10px] uppercase font-bold">
                                ${v.status}
                                <span class="w-1.5 h-1.5 rounded-full ${dotColor}"></span>
                            </span>
                        </div>
                        `;
                    }).join('')}
                </div>
            </div>`;
        }

        // Circular progress logic (SVG)
        const radius = 24;
        const circumference = 2 * Math.PI * radius;
        const strokeDashoffset = circumference - (progress / 100) * circumference;

        return `
            <div class="flex flex-col p-4 rounded-2xl bg-white border border-gray-200 shadow-sm ${opacityClass} transition-all relative group" data-queue-id="${id}">
                
                <div class="flex items-start gap-4">
                    <!-- Circular Progress -->
                    <div class="relative w-14 h-14 shrink-0 flex items-center justify-center">
                        <svg class="transform -rotate-90 w-14 h-14">
                            <!-- Background circle -->
                            <circle cx="28" cy="28" r="${radius}" stroke="currentColor" stroke-width="4" fill="transparent" class="text-gray-100" />
                            <!-- Progress circle -->
                            <circle cx="28" cy="28" r="${radius}" stroke="currentColor" stroke-width="4" fill="transparent" class="${isCompleted ? 'text-green-500' : isFailed ? 'text-red-500' : 'text-gray-900'} transition-all duration-500 ease-out" stroke-dasharray="${circumference}" stroke-dashoffset="${strokeDashoffset}" stroke-linecap="round" />
                        </svg>
                        <span class="absolute text-xs font-bold ${isCompleted ? 'text-green-600' : isFailed ? 'text-red-600' : 'text-gray-900'}">${isCompleted ? '✓' : isFailed ? '!' : progress + '%'}</span>
                    </div>

                    <!-- Details -->
                    <div class="flex-1 min-w-0 pt-1">
                        <div class="flex justify-between items-start gap-2">
                            <h4 class="font-bold text-sm text-gray-900 line-clamp-1" title="${this.escapeHtml(title)}">
                                ${this.escapeHtml(title)}
                            </h4>
                            <button class="delete-btn text-gray-400 hover:text-red-500 transition-colors p-0.5" data-id="${id}">
                                <span class="material-symbols-outlined text-[18px]">close</span>
                            </button>
                        </div>
                        <p class="text-xs text-gray-500 font-medium mt-1">${formatBadge} • ${statusText}</p>
                        
                        <!-- Linear Progress Bar -->
                        <div class="w-full h-1.5 rounded-full bg-gray-100 overflow-hidden mt-3">
                            <div class="h-full ${isCompleted ? 'bg-green-500' : isFailed ? 'bg-red-500' : 'bg-gray-900'} transition-all duration-300 ease-out" style="width: ${progress}%"></div>
                        </div>
                    </div>
                </div>

                ${playlistHtml}

                <!-- Actions -->
                ${isCompleted ? `
                    <button class="download-btn mt-4 w-full h-9 rounded-lg bg-gray-50 hover:bg-gray-100 text-gray-900 font-bold text-xs transition-colors border border-gray-200 flex items-center justify-center gap-2" data-id="${id}">
                        <span class="material-symbols-outlined text-[16px]">download</span>
                        Save File
                    </button>
                ` : ''}

                ${isFailed ? `
                    <p class="text-xs text-red-500 mt-3 font-medium text-center">Download failed. Check logs.</p>
                ` : ''}
            </div>
        `;
    }

    /**
     * Render empty state
     */
    renderEmptyState() {
        if (!this.queueContainer) return;

        this.queueContainer.innerHTML = `
            <div class="flex flex-col items-center justify-center py-12 text-center h-full">
                <div class="w-12 h-12 rounded-full bg-gray-50 border border-gray-100 flex items-center justify-center mb-4">
                    <span class="material-symbols-outlined text-gray-400">check</span>
                </div>
                <p class="text-sm font-bold text-gray-900">All caught up</p>
                <p class="text-xs text-gray-500 mt-1">No active downloads</p>
            </div>
        `;
    }

    /**
     * Attach event listeners to buttons
     */
    attachEventListeners() {
        // Delete buttons
        document.querySelectorAll('.delete-btn').forEach(btn => {
            btn.addEventListener('click', (e) => {
                const id = parseInt(btn.dataset.id);
                this.handleDelete(id);
            });
        });

        // Download buttons
        document.querySelectorAll('.download-btn').forEach(btn => {
            btn.addEventListener('click', (e) => {
                const id = parseInt(btn.dataset.id);
                this.handleDownload(id);
            });
        });
    }

    /**
     * Handle file download
     */
    async handleDownload(id) {
        try {
            console.log(`📥 Downloading file for ID: ${id}`);

            // Create hidden link and trigger download
            const link = document.createElement('a');
            link.href = `/api/downloads/file/${id}/`;
            link.style.display = 'none';
            document.body.appendChild(link);
            link.click();
            document.body.removeChild(link);

            this.showSuccess('Download started!');

        } catch (error) {
            console.error('❌ Download failed:', error);
            this.showError('Failed to download file');
        }
    }

    /**
     * Handle delete with confirmation
     */
    async handleDelete(id) {
        // Find the item to get its title
        const item = this.lastQueueData?.queue.find(q => q.id === id);
        const title = item ? item.title : 'this download';

        // Show confirmation modal
        if (!confirm(`Delete "${title}"?\n\nThis will remove the download from queue and delete the file if completed.`)) {
            return;
        }

        try {
            console.log(`🗑️ Deleting download ID: ${id}`);

            const response = await fetch(`/api/downloads/delete/${id}/`, {
                method: 'DELETE',
                credentials: 'same-origin',
                headers: {
                    'X-CSRFToken': this.getCSRFToken(),
                    'Content-Type': 'application/json',
                }
            });

            if (response.status === 401 || response.status === 403) {
                console.error('❌ Authentication failed');
                window.location.href = '/accounts/login/';
                return;
            }

            if (!response.ok) {
                throw new Error(`HTTP ${response.status}`);
            }

            // Remove item from UI immediately
            const itemElement = document.querySelector(`[data-queue-id="${id}"]`);
            if (itemElement) {
                itemElement.style.opacity = '0';
                itemElement.style.transform = 'translateX(20px)';
                setTimeout(() => {
                    itemElement.remove();
                    // Fetch updated queue
                    this.fetchQueue();
                }, 300);
            }

            this.showSuccess('Download deleted');

        } catch (error) {
            console.error('❌ Delete failed:', error);
            this.showError('Failed to delete download');
        }
    }

    /**
     * Get CSRF token from cookies
     */
    getCSRFToken() {
        const name = 'csrftoken';
        const cookies = document.cookie.split(';');
        for (let cookie of cookies) {
            const [key, value] = cookie.trim().split('=');
            if (key === name) {
                return decodeURIComponent(value);
            }
        }
        return '';
    }

    /**
     * Escape HTML to prevent XSS
     */
    escapeHtml(text) {
        const div = document.createElement('div');
        div.textContent = text;
        return div.innerHTML;
    }

    /**
     * Show error message
     */
    showError(message) {
        console.error('❌', message);
        if (window.toast) {
            window.toast.error(message);
        }
    }

    /**
     * Clear error message
     */
    clearError() {
        // Error toasts auto-dismiss
    }

    /**
     * Show success message
     */
    showSuccess(message) {
        console.log('✅', message);
        if (window.toast) {
            window.toast.success(message);
        }
    }

    /**
     * Cleanup and destroy
     */
    destroy() {
        this.stopPolling();
        console.log('🛑 Queue Manager destroyed');
    }
}

// Initialize on page load
document.addEventListener('DOMContentLoaded', () => {
    const queueManager = new QueueManager();
    queueManager.init();

    // Expose globally for debugging
    window.queueManager = queueManager;
});
self.addEventListener('push',(e)=>{const d=e.data?e.data.json():{};e.waitUntil(self.registration.showNotification(d.title||'Dropmate',{body:d.body,data:d.url||'/'}))});
self.addEventListener('notificationclick',(e)=>{e.notification.close();e.waitUntil(clients.openWindow(e.notification.data||'/'))});

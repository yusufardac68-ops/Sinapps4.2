import { Component, OnInit, ChangeDetectionStrategy, signal, effect, ChangeDetectorRef, WritableSignal, untracked, computed } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';

// Firebase imports
import { initializeApp, FirebaseApp } from "firebase/app";
import { getAuth, signInAnonymously, onAuthStateChanged, Auth } from "firebase/auth";
import { getFirestore, doc, addDoc, setDoc, onSnapshot, collection, query, deleteDoc, updateDoc, serverTimestamp, orderBy, Firestore } from "firebase/firestore";

declare var confetti: any;

interface UserStats {
    xp: number;
    level: number;
}

interface Store {
    tasks: any[];
    todos: any[];
    routines: any[];
    routineHistory: any[];
    brainDump: any[];
    medicationHistory: any[];
    userStats: UserStats;
    sleepHistory: any[];
    habits: any[];
    habitHistory: any[];
    rewards: any[];
    rewardHistory: any[];
    dailyJournals: any[];
}

type ViewType = 'homepage-view' | 'adhd-view' | 'routines-view' | 'sleep-view' | 'store-view' | 'global-calendar-view' | 'archive-view';
type ModalType = 'tpl-add-todo' | 'tpl-add-task' | 'tpl-add-routine' | 'tpl-add-event' | 'tpl-add-habit' | 'tpl-add-reward' | 'tpl-ios-install' | null;

interface CalendarDay {
  date: Date;
  dateStr: string;
  isCurrentMonth: boolean;
  isToday: boolean;
  hasData: boolean;
}

@Component({
  selector: 'app-root',
  templateUrl: './app.component.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [CommonModule, FormsModule]
})
export class AppComponent implements OnInit {
    // --- STATE SIGNALS ---
    activeView = signal<ViewType>('homepage-view');
    store: WritableSignal<Store> = signal({
        tasks: [], todos: [], routines: [], routineHistory: [], brainDump: [], medicationHistory: [], 
        userStats: { xp: 0, level: 1 }, sleepHistory: [], habits: [], habitHistory: [], rewards: [],
        rewardHistory: [], dailyJournals: []
    });

    // --- UI STATE SIGNALS ---
    isModalOpen = signal(false);
    activeModalTemplate = signal<ModalType>(null);
    pwaInstallPrompt: any = null;
    showPwaButton = signal(false);
    isIos = signal(false);

    // --- FOCUS TIMER STATE ---
    focusInterval: any;
    focusTotal = signal(25 * 60);
    focusLeft = signal(25 * 60);
    isFocusRunning = signal(false);
    focusModeName = signal('Odak');
    get focusCircleOffset() {
        return 377 * (1 - this.focusLeft() / this.focusTotal());
    }

    // --- CALENDAR STATE ---
    calendarDisplayDate = signal(new Date());
    selectedCalendarDate = signal(new Date().toISOString().split('T')[0]);
    _selectedDate: string | null = new Date().toISOString().split('T')[0];
    
    // --- HELPER PROPS for TEMPLATE ---
    todayISO = new Date().toISOString().split('T')[0];

    // --- DERIVED/COMPUTED SIGNALS & GETTERS ---
    get userXP() { return this.store().userStats.xp; }
    get headerXpProgress() { return (this.userXP % 1000) / 10; }
    get incompleteTodos() { return this.store().todos.filter(t => !t.completed); }
    get completedTodos() { return this.store().todos.filter(t => t.completed); }
    get activeTasks() { return this.store().tasks.filter(t => t.status !== 'completed'); }
    get completedTasks() { return this.store().tasks.filter(t => t.status === 'completed'); }
    
    private safeSort = (a: any, b: any) => {
        const timeA = a.createdAt?.toMillis ? a.createdAt.toMillis() : (a.createdAt || 0);
        const timeB = b.createdAt?.toMillis ? b.createdAt.toMillis() : (b.createdAt || 0);
        return timeB - timeA;
    };

    get sortedSleepHistory() { return [...this.store().sleepHistory].sort(this.safeSort); }
    get sortedRewardHistory() { return [...this.store().rewardHistory].sort(this.safeSort).slice(0, 5); }

    calendarDaysWithData = computed<CalendarDay[]>(() => {
        const date = this.calendarDisplayDate();
        const year = date.getFullYear();
        const month = date.getMonth();
        const firstDayOfMonth = new Date(year, month, 1);
        const lastDayOfMonth = new Date(year, month + 1, 0);
        const daysInMonth = lastDayOfMonth.getDate();
        const startDayOfWeek = (firstDayOfMonth.getDay() + 6) % 7; // 0=Pzt

        const days: CalendarDay[] = [];
        const tasks = this.store().tasks;

        // Previous month's days
        for (let i = 0; i < startDayOfWeek; i++) {
            const prevMonthDay = new Date(year, month, i - startDayOfWeek + 1);
            days.push({ date: prevMonthDay, dateStr: '', isCurrentMonth: false, isToday: false, hasData: false });
        }

        // Current month's days
        for (let i = 1; i <= daysInMonth; i++) {
            const currentDay = new Date(year, month, i);
            const dateStr = currentDay.toISOString().split('T')[0];
            const hasData = tasks.some(t => t.dueDate === dateStr || t.startDate === dateStr);
            days.push({ date: currentDay, dateStr, isCurrentMonth: true, isToday: dateStr === this.todayISO, hasData });
        }
        
        // Next month's days
        const remaining = 42 - days.length; // 6 weeks grid
        for (let i = 1; i <= remaining; i++) {
            const nextMonthDay = new Date(year, month + 1, i);
            days.push({ date: nextMonthDay, dateStr: '', isCurrentMonth: false, isToday: false, hasData: false });
        }
        return days;
    });

    get eventsForSelectedDate() {
        const selected = this.selectedCalendarDate();
        return this.store().tasks.filter(t => t.dueDate === selected || t.startDate === selected);
    }

    // --- Form Models ---
    dailyJournalInput = '';
    
    // --- FIREBASE ---
    private db!: Firestore;
    private auth!: Auth;

    constructor(private cdr: ChangeDetectorRef) {
        effect(() => {
            const entry = this.store().dailyJournals.find(j => j.date === this.todayISO);
            untracked(() => { this.dailyJournalInput = entry ? entry.text : ''; });
            this.cdr.detectChanges();
        });
    }

    ngOnInit(): void {
        this.initializeFirebase();
        this.setupPWA();
        setInterval(() => this.cdr.detectChanges(), 60000);
        
        if ('serviceWorker' in navigator) {
            const swContent = `self.addEventListener('fetch', e => e.respondWith(fetch(e.request)));`;
            const blob = new Blob([swContent], {type: 'application/javascript'});
            navigator.serviceWorker.register(URL.createObjectURL(blob)).catch(e => console.log('SW Fail:', e));
        }
    }

    private initializeFirebase(): void {
        const firebaseConfig = { apiKey: "AIzaSyD7pjFyUcRGuc5u7cnp6mKV93wGlmG4aus", authDomain: "is-takip-857d0.firebaseapp.com", projectId: "is-takip-857d0", storageBucket: "is-takip-857d0.appspot.com", messagingSenderId: "1049179260564", appId: "1:1049179260564:web:87451ec04eb7a7b9759681" };
        const app = initializeApp(firebaseConfig);
        this.db = getFirestore(app);
        this.auth = getAuth(app);
        if (Notification.permission !== "granted") Notification.requestPermission();

        onAuthStateChanged(this.auth, async (user) => {
            if (user) {
                this.startListeners(firebaseConfig.projectId);
                this.initDefaultData(firebaseConfig.projectId);
            } else { await signInAnonymously(this.auth); }
        });
    }

    private startListeners(appId: string): void {
        const path = (c: string) => `/artifacts/${appId}/public/data/${c}`;
        const collectionsToListen = ['todos', 'tasks', 'routines', 'routineHistory', 'medicationHistory', 'sleepHistory', 'habits', 'habitHistory', 'rewards', 'rewardHistory', 'dailyJournals'];
        
        collectionsToListen.forEach(c => onSnapshot(collection(this.db, path(c)), s => this.store.update(st => ({ ...st, [c]: s.docs.map(d => ({ id: d.id, ...d.data() })) }))));
        onSnapshot(query(collection(this.db, path('brainDump')), orderBy('createdAt', 'desc')), s => this.store.update(st => ({ ...st, brainDump: s.docs.map(d => ({ id: d.id, ...d.data() })) })));
        onSnapshot(doc(this.db, path('userStats'), 'main'), s => this.store.update(st => ({ ...st, userStats: s.exists() ? s.data() as UserStats : { xp: 0, level: 1 } })));
    }

    private initDefaultData(appId: string): void {
        setTimeout(() => {
            const currentStore = this.store();
            if (currentStore.habits.length === 0) {
                [{name: "Sosyal Medya < 1s", xp: 50}, {name: "30dk Yürüyüş", xp: 40}, {name: "Ağırlık Antrenmanı", xp: 60}].forEach(h => addDoc(collection(this.db, `/artifacts/${appId}/public/data/habits`), h));
            }
            if (currentStore.rewards.length === 0) {
                addDoc(collection(this.db, `/artifacts/${appId}/public/data/rewards`), {name: "1 Saat FC26", cost: 50});
            }
        }, 2000);
    }

    setView(view: ViewType): void { this.activeView.set(view); }

    // --- TEMPLATE HELPER METHODS ---
    getMedicationRecord(medName: string) { return this.store().medicationHistory.find(m => m.name === medName && m.date === this.todayISO); }
    getHabitRecordForToday(habitId: string) { return this.store().habitHistory.find(h => h.habitId === habitId && h.date === this.todayISO); }
    getRewardById(rewardId: string) { return this.store().rewards.find(r => r.id === rewardId); }
    
    // --- MODAL LOGIC ---
    openModal(template: ModalType): void {
        if (template === 'tpl-add-event') { this._selectedDate = this.selectedCalendarDate(); }
        this.activeModalTemplate.set(template);
        this.isModalOpen.set(true);
    }
    closeModal(): void { this.isModalOpen.set(false); this.activeModalTemplate.set(null); }
    
    // --- DATA MANIPULATION ---
    async delDoc(c: string, id: string): Promise<void> { if (confirm('Bu öğeyi silmek istediğine emin misin?')) { await deleteDoc(doc(this.db, `/artifacts/is-takip-857d0/public/data/${c}/${id}`)); } }
    async addXP(amount: number): Promise<void> {
        const statsRef = doc(this.db, `/artifacts/is-takip-857d0/public/data/userStats`, 'main');
        await setDoc(statsRef, { xp: (this.store().userStats.xp || 0) + amount }, { merge: true });
        if (amount > 0) {
            this.showXPFloat(amount);
            if (typeof confetti !== 'undefined') confetti({ particleCount: 100, spread: 70, origin: { y: 0.6 } });
        }
    }
    showXPFloat(amount: number): void {
        const el = document.createElement('div');
        el.className = 'xp-float';
        el.textContent = `+${amount} XP`;
        el.style.left = '50%';
        el.style.top = '50%';
        document.body.appendChild(el);
        setTimeout(() => el.remove(), 1500);
    }
    
    // --- TODO & TASK ---
    async handleAddTodo(event: Event) {
        event.preventDefault();
        const name = ((event.target as HTMLFormElement).elements.namedItem('name') as HTMLInputElement).value;
        await addDoc(collection(this.db, `/artifacts/is-takip-857d0/public/data/todos`), { name, completed: false, createdAt: serverTimestamp() });
        this.closeModal();
    }
    async doTodo(id: string) { await updateDoc(doc(this.db, `/artifacts/is-takip-857d0/public/data/todos/${id}`), { completed: true }); this.addXP(10); }
    async handleAddTask(event: Event) {
        event.preventDefault();
        const d = new FormData(event.target as HTMLFormElement);
        await addDoc(collection(this.db, `/artifacts/is-takip-857d0/public/data/tasks`), { name:d.get('name'), startDate:d.get('start'), endDate:d.get('end'), type:'task', status:'active', createdAt:serverTimestamp() });
        this.closeModal();
    }
    async completeTask(id: string) { await updateDoc(doc(this.db, `/artifacts/is-takip-857d0/public/data/tasks/${id}`), { status: 'completed' }); this.addXP(30); }

    // --- ROUTINE ---
    async handleAddRoutine(event: Event) {
        event.preventDefault();
        const form = event.target as HTMLFormElement, d = new FormData(form), isDaily = (form.elements.namedItem('isDaily') as HTMLInputElement).checked;
        await addDoc(collection(this.db, `/artifacts/is-takip-857d0/public/data/routines`), { name: d.get('name'), dayOfWeek: isDaily ? 'all' : d.get('day'), time: isDaily ? '' : d.get('time'), type: isDaily ? 'daily' : 'weekly', createdAt: serverTimestamp() });
        this.closeModal();
    }
    async logRoutine(rid: string, status: 'completed' | 'skipped') { await addDoc(collection(this.db, `/artifacts/is-takip-857d0/public/data/routineHistory`), { routineId: rid, date: this.todayISO, status, createdAt: serverTimestamp() }); if (status === 'completed') this.addXP(20); }

    // --- BRAIN DUMP ---
    async handleAddBrainDump(event: Event) {
        event.preventDefault();
        const input = (event.target as HTMLFormElement).elements.namedItem('thought') as HTMLInputElement;
        if (input.value.trim()) { await addDoc(collection(this.db, `/artifacts/is-takip-857d0/public/data/brainDump`), { text: input.value.trim(), createdAt: serverTimestamp() }); input.value = ''; this.addXP(5); }
    }

    // --- MEDICATION ---
    async takeMed(medName: string, status: 'taken' | 'skipped', dosage: string) { await addDoc(collection(this.db, `/artifacts/is-takip-857d0/public/data/medicationHistory`), { name: medName, dosage, date: this.todayISO, status, createdAt: serverTimestamp() }); if(status === 'taken') this.addXP(20); }
    
    // --- SLEEP ---
    async handleSleepSubmit(event: Event) {
        event.preventDefault();
        const form = event.target as HTMLFormElement, bed = (form.elements.namedItem('bedtime') as HTMLInputElement).value, wake = (form.elements.namedItem('waketime') as HTMLInputElement).value;
        if (!bed || !wake) return;
        let bedDate = new Date(`2000-01-01T${bed}`), wakeDate = new Date(`2000-01-01T${wake}`);
        if (wakeDate <= bedDate) wakeDate.setDate(wakeDate.getDate() + 1);
        const durationHours = (wakeDate.getTime() - bedDate.getTime()) / 36e5;
        let earnedXP = 0, reasons = [];
        if (durationHours >= 7) { earnedXP += 30; reasons.push("7+ Saat Uyku"); }
        if (parseInt(bed.split(':')[0]) <= 23) { earnedXP += 20; reasons.push("Erken Yatış"); }
        await addDoc(collection(this.db, `/artifacts/is-takip-857d0/public/data/sleepHistory`), { date: this.todayISO, bedtime: bed, waketime: wake, duration: durationHours.toFixed(1), xpEarned: earnedXP, createdAt: serverTimestamp() });
        if(earnedXP > 0) { this.addXP(earnedXP); alert(`Harika! ${reasons.join(' ve ')} için toplam ${earnedXP} XP kazandın.`); }
        form.reset();
    }
    
    // --- HABITS & STORE ---
    async handleAddHabit(event: Event) { event.preventDefault(); const d = new FormData(event.target as HTMLFormElement); await addDoc(collection(this.db, `/artifacts/is-takip-857d0/public/data/habits`), { name:d.get('name'), xp: parseInt(d.get('xp') as string) }); this.closeModal(); }
    async handleAddReward(event: Event) { event.preventDefault(); const d = new FormData(event.target as HTMLFormElement); await addDoc(collection(this.db, `/artifacts/is-takip-857d0/public/data/rewards`), { name:d.get('name'), cost: parseInt(d.get('cost') as string) }); this.closeModal(); }
    async checkHabit(hid: string, xp: number) { if (this.getHabitRecordForToday(hid)) return; await addDoc(collection(this.db, `/artifacts/is-takip-857d0/public/data/habitHistory`), { habitId: hid, date: this.todayISO, xp, createdAt: serverTimestamp() }); this.addXP(xp); }
    async buyReward(rid: string, cost: number) { if (this.userXP < cost) return alert("Yetersiz XP!"); await addDoc(collection(this.db, `/artifacts/is-takip-857d0/public/data/rewardHistory`), { rewardId: rid, cost, date: this.todayISO, createdAt: serverTimestamp() }); this.addXP(-cost); alert("İyi eğlenceler! Ödülünü aldın."); }
    
    // --- JOURNAL ---
    async saveJournal() {
        const existing = this.store().dailyJournals.find(j => j.date === this.todayISO);
        const path = `/artifacts/is-takip-857d0/public/data/dailyJournals`;
        if (existing) { await updateDoc(doc(this.db, `${path}/${existing.id}`), { text: this.dailyJournalInput }); } 
        else { await addDoc(collection(this.db, path), { date: this.todayISO, text: this.dailyJournalInput, createdAt: serverTimestamp() }); }
        alert("Günlük kaydedildi.");
    }

    // --- FOCUS TIMER ---
    stopFocusMode(): void { if (this.focusInterval) clearInterval(this.focusInterval); this.isFocusRunning.set(false); }
    setTimer(minutes: number, name: string) { this.stopFocusMode(); this.focusTotal.set(minutes * 60); this.focusLeft.set(minutes * 60); this.focusModeName.set(name); }
    toggleFocusTimer() { if (this.isFocusRunning()) { this.stopFocusMode(); } else { if (Notification.permission !== "granted") Notification.requestPermission(); this.isFocusRunning.set(true); this.focusInterval = setInterval(() => { this.focusLeft.update(v => v - 1); if (this.focusLeft() <= 0) { this.stopFocusMode(); this.addXP(50); this.sendNotification("SİNAPPS - Süre Doldu! 🔔", `${this.focusModeName()} tamamlandı. +50 XP kazandın!`); } }, 1000); } }
    formatTime(seconds: number): string { return `${Math.floor(seconds/60).toString().padStart(2,'0')}:${(seconds%60).toString().padStart(2,'0')}`; }

    // --- PWA ---
    private setupPWA() {
        this.isIos.set(/iPhone|iPad|iPod/.test(navigator.userAgent) && !(window as any).MSStream);
        const isStandalone = window.matchMedia('(display-mode: standalone)').matches || (window.navigator as any).standalone;
        if (isStandalone) return;
        window.addEventListener('beforeinstallprompt', (e: any) => { e.preventDefault(); this.pwaInstallPrompt = e; this.showPwaButton.set(true); });
        if (this.isIos()) this.showPwaButton.set(true);
    }
    installPWA() { if (this.isIos()) { this.openModal('tpl-ios-install'); } else if (this.pwaInstallPrompt) { this.pwaInstallPrompt.prompt().then((res: any) => { if (res.outcome === 'accepted') this.showPwaButton.set(false); this.pwaInstallPrompt = null; }); } }

    // --- CALENDAR & EVENTS ---
    prevMonth() { this.calendarDisplayDate.update(d => new Date(d.getFullYear(), d.getMonth() - 1, 1)); }
    nextMonth() { this.calendarDisplayDate.update(d => new Date(d.getFullYear(), d.getMonth() + 1, 1)); }
    selectDate(dateStr: string) { if(dateStr) this.selectedCalendarDate.set(dateStr); }
    async handleAddEvent(event: Event) {
        event.preventDefault();
        const d = new FormData(event.target as HTMLFormElement);
        await addDoc(collection(this.db, `/artifacts/is-takip-857d0/public/data/tasks`), { name:d.get('name'), dueDate:d.get('date'), time:d.get('time'), type:'event', status: 'active', createdAt:serverTimestamp() });
        this.closeModal();
    }
    
    // UTILS
    sendNotification(title: string, body: string) { if (Notification.permission === "granted") new Notification(title, { body, icon: "https://via.placeholder.com/128?text=S" }); else alert(`${title}\n${body}`); }
}

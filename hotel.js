
require("dotenv").config();
const axios = require("axios");

const api = axios.create({
    baseURL: process.env.HOTEL_API,
    headers: {
        Authorization: `Bearer ${process.env.HOTEL_KEY}`,
        "Content-Type": "application/json"
    },
    timeout: 20000
});

let lastEventId = 0;
let repairBusy = false;

const bookings = new Map();
const handledEvents = new Set();
const repliedMessages = new Set();
const pendingArrivals = new Map();

const cleaningQueue = [];
const cleaningStarted = new Set();
const repairQueue = [];

let noticeRooms = new Set();
let noticeActive = false;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function getList(data, key) {
    if (Array.isArray(data)) return data;
    if (Array.isArray(data?.[key])) return data[key];
    return [];
}

// API request with limited retries
async function request(method, url, body) {
    let lastError;

    for (let i = 0; i < 4; i++) {
        try {
            let res;

            if (method === "get") {
                res = await api.get(url);
            } else {
                res = await api.post(url, body);
            }

            if (res.data?.error) {
                throw new Error(res.data.error);
            }

            return res;

        } catch (error) {
            lastError = error;

            const message =
                error.response?.data?.error ||
                error.message ||
                "";

            if (String(message).toLowerCase().includes("hotel day is over")) {
                throw new Error("HOTEL_DAY_OVER");
            }

            if (String(message).toLowerCase().includes("could not move")) {
                throw error;
            }

            console.log("API retry:", message);
            await sleep(1500 * (i + 1));
        }
    }

    throw lastError;
}

async function getRooms() {
    const res = await request("get", "/rooms");
    return getList(res.data, "rooms");
}

async function getBookings() {
    const res = await request("get", "/bookings");
    return getList(res.data, "bookings");
}


function saveBooking(data) {
    if (!data) return;

    let booking = data.booking || data;

    if (booking.data) {
        booking = booking.data.booking || booking.data;
    }

    if (booking.booking_id) {
        const oldBooking = bookings.get(booking.booking_id) || {};

        bookings.set(booking.booking_id, {
            ...oldBooking,
            ...booking
        });

        console.log("Booking saved:", booking.booking_id);
    } else {
        console.log("Booking event has no booking details:", JSON.stringify(data));
    }
}


async function refreshBookings() {
    try {
        const list = await getBookings();

        for (const booking of list) {
            saveBooking(booking);
        }
    } catch (error) {
        console.log("Booking refresh failed:", error.message);
    }
}

// Room size
function roomRank(room) {
    const type = String(room.type || "").toLowerCase();

    if (type.includes("family")) return 3;
    if (type.includes("double")) return 2;
    if (type.includes("single")) return 1;

    const digit = Number(String(room.room).slice(-1));

    if (digit === 5) return 3;
    if (digit === 3 || digit === 4) return 2;

    return 1;
}


function typeRank(booking) {
    const type = String(booking.room_type || "").toLowerCase();
    const comment = String(booking.comment || "").toLowerCase();

    let rank = 1;

    if (type.includes("family")) rank = 3;
    else if (type.includes("double")) rank = 2;

    // Guest needs a bigger room
    if (/bigger bed|larger room|more space|upgrade|joining me|extra guest/.test(comment)) {
        rank = Math.max(rank, 2);
    }

    if (/family room|much larger room/.test(comment)) {
        rank = 3;
    }

    return rank;
}



function getFloorPreference(comment) {
    const text = String(comment || "").toLowerCase();

    let minFloor = 1;
    let maxFloor = 4;

    const higher = text.match(/floor\s*(\d)\s*(?:or higher|or above|and above|\+)/);
    const above = text.match(/above\s*(?:the\s*)?(\d)(?:st|nd|rd|th)?\s*floor/);
    const exact = text.match(/(?:on|prefer|preferably|want|need|at)\s*(?:the\s*)?(\d)(?:st|nd|rd|th)?\s*floor/);
    const below = text.match(/(?:nothing|not|no|avoid)\s*(?:above|higher than)\s*(?:the\s*)?(\w+)/);

    if (higher) {
        minFloor = Number(higher[1]);
    } else if (above) {
        minFloor = Number(above[1]) + 1;
    } else if (exact) {
        minFloor = Number(exact[1]);
        maxFloor = minFloor;
    }

    if (/nothing above the second floor|not above the second floor|no higher than the second floor/.test(text)) {
        maxFloor = 2;
    }

    if (/ground floor|first floor|floor 1|lower floor/.test(text)) {
        minFloor = 1;
        maxFloor = 1;
    }

    return { minFloor, maxFloor };
}


function suitableRoom(room, booking) {
    const number = Number(room.room);
    const floor = Number(room.floor || Math.floor(number / 100));

    const comment = String(booking.comment || "").toLowerCase();

    if (room.occupied_by) return false;
    if (room.clean !== true) return false;
    if (room.cleaner_inside) return false;

    if (noticeRooms.has(String(room.room))) return false;

    if (roomRank(room) < typeRank(booking)) {
        return false;
    }

    if (booking.step_free && floor !== 1) {
        return false;
    }

    const preference = getFloorPreference(comment);

    if (floor < preference.minFloor || floor > preference.maxFloor) {
        return false;
    }

    return true;
}

// Assign room
async function assignRoom(bookingId, room) {
    await request("post", "/assign", {
        booking_id: bookingId,
        room: room
    });

    console.log("Room assigned:", bookingId, room);
}

// Find the best available room
async function findRoom(booking) {
    const rooms = await getRooms();

    const available = rooms.filter(room =>
        suitableRoom(room, booking)
    );

    available.sort((a, b) => {
        const rankDifference = roomRank(a) - roomRank(b);

        if (rankDifference !== 0) return rankDifference;

        return Number(a.room) - Number(b.room);
    });

    return available;
}

// Handle guest arrival


async function handleArrival(event) {
    const bookingId = event.data.booking_id;

    pendingArrivals.set(bookingId, true);

    await tryPendingArrival(bookingId);
}

async function tryPendingArrival(bookingId) {
    let booking = bookings.get(bookingId);

    if (!booking) {
        await refreshBookings();
        booking = bookings.get(bookingId);
    }

    if (!booking) {
        console.log("Waiting for booking details:", bookingId);
        return;
    }

    if (booking.room) {
        pendingArrivals.delete(bookingId);
        return;
    }

    const available = await findRoom(booking);

    for (const room of available) {
        try {
            await assignRoom(bookingId, room.room);
            booking.room = room.room;
            pendingArrivals.delete(bookingId);
            return;
        } catch (error) {
            console.log("Room rejected:", room.room);
        }
    }

    console.log("Waiting for a suitable room:", bookingId);
}


// Cleaning queue
function addCleaning(room) {
    if (!room) return;

    room = String(room);

    if (
        cleaningQueue.includes(room) ||
        cleaningStarted.has(room)
    ) return;

    cleaningQueue.push(room);
}

async function manageCleaning() {
    const rooms = await getRooms();

    let active = rooms.filter(r => r.cleaner_inside).length;

    for (const room of rooms) {
        if (
            room.clean === false &&
            !room.occupied_by &&
            !room.cleaner_inside
        ) {
            addCleaning(room.room);
        }
    }

    while (active < 2 && cleaningQueue.length > 0) {
        const room = cleaningQueue[0];

        const info = rooms.find(
            r => String(r.room) === room
        );

        if (
            !info ||
            info.clean ||
            info.occupied_by ||
            info.cleaner_inside
        ) {
            cleaningQueue.shift();
            continue;
        }

        try {
            await request("post", "/clean", { room });

            cleaningQueue.shift();
            cleaningStarted.add(room);
            active++;

            console.log("Cleaning started:", room);

        } catch (error) {
            console.log("Cleaning request failed:", room);
            break;
        }
    }
}

// Repair queue
function addRepair(room) {
    if (!room) return;

    room = String(room);

    if (!repairQueue.includes(room)) {
        repairQueue.push(room);
    }
}

async function manageRepair() {
    if (repairBusy || repairQueue.length === 0) return;

    const room = repairQueue[0];

    try {
        await request("post", "/repair", { room });

        repairQueue.shift();
        repairBusy = true;

        console.log("Repair started:", room);

    } catch (error) {
        console.log("Repair request failed:", room);
    }
}

// Guest message handling
async function handleMessage(event) {
    const msg = event.data;
    const messageId = msg.message_id;

    if (!messageId || repliedMessages.has(messageId)) return;

    const text = String(msg.text || "").toLowerCase();

    const topics = [];

    const refund = /refund|money back|reimburse/.test(text);

    const safety =
        /fire|smoke|unsafe|danger|hurt|injury|emergency|gas leak|flood|electric shock/.test(text);

    const noise = /noise|loud|disturbance/.test(text);

    const problem =
        /broken|not working|does not work|stopped working|leaking|faulty/.test(text);

    const lost =
        /lost|missing item|forgot|left behind/.test(text);

    const late = /late arrival|arriving late/.test(text);

    const early = /early check|check in early/.test(text);

    if (refund) topics.push("refund");
    if (safety) topics.push("safety");
    if (noise) topics.push("noise");
    if (problem) topics.push("room_problem");
    if (lost) topics.push("lost_property");
    if (late) topics.push("late_arrival");
    if (early) topics.push("early_checkin");

    if (topics.length === 0) {
        topics.push("question");
    }

    let answer =
        "Thank you for informing us. Our team will look into this and assist you.";

    if (refund) {
        answer =
            "I understand your refund request. I have forwarded it to our manager for review. Only the manager can approve refunds.";
    }
    else if (safety) {
        answer =
            "Thank you for reporting this. I am escalating this safety concern to our team immediately.";
    }
    else if (problem) {
        answer =
            "Thank you for reporting this. Our maintenance team will check the issue.";
    }
    else if (noise) {
        answer =
            "Sorry for the disturbance. Our team will look into the noise issue.";
    }
    else if (lost) {
        answer =
            "Thank you for informing us. Our team will check and help locate your property.";
    }
    else if (late) {
        answer =
            "Thank you for informing us. We have noted your late arrival.";
    }
    else if (early) {
        answer =
            "Thank you for your request. We will check early check-in availability.";
    }

    if (problem) {
        let booking = bookings.get(msg.booking_id);

        if (!booking?.room) {
            await refreshBookings();
            booking = bookings.get(msg.booking_id);
        }

        if (booking?.room) {
            addRepair(booking.room);
        }
    }

    await request("post", "/reply", {
        message_id: messageId,
        text: answer,
        topics,
        escalate: refund || safety
    });

    repliedMessages.add(messageId);

    console.log("Replied to guest:", messageId);
}

// Safety notice
async function handleNotice(text) {
    console.log("IMPORTANT NOTICE:", text);

    const matches = String(text).match(/\b[1-4]0[1-5]\b/g) || [];

    for (const room of matches) {
        noticeRooms.add(room);
    }

    noticeActive = true;

    console.log("Restricted rooms:", [...noticeRooms]);

    await moveNoticeGuests();
}

async function moveNoticeGuests() {
    if (!noticeActive) return;

    const rooms = await getRooms();

    for (const roomNumber of noticeRooms) {
        const currentRoom = rooms.find(
            r => String(r.room) === roomNumber
        );

        if (!currentRoom) continue;

        if (currentRoom.occupied_by) {
            let booking = [...bookings.values()].find(
                b => String(b.room) === roomNumber
            );

            if (!booking) {
                await refreshBookings();

                booking = [...bookings.values()].find(
                    b => String(b.room) === roomNumber
                );
            }

            if (!booking) {
                console.log("Guest booking not found in:", roomNumber);
                continue;
            }

            const alternatives = rooms
                .filter(r => suitableRoom(r, booking))
                .sort((a, b) => Number(a.room) - Number(b.room));

            let moved = false;

            for (const destination of alternatives) {
                try {
                    await assignRoom(
                        booking.booking_id,
                        destination.room
                    );

                    booking.room = destination.room;
                    addCleaning(roomNumber);
                    moved = true;
                    break;

                } catch (error) {
                    console.log("Alternative room rejected:", destination.room);
                }
            }

            if (!moved) {
                console.log("No alternative room for:", booking.guest);
            }
        }
    }

    // Cleaning is handled by the normal cleaning manager.
}

// Process hotel events
async function handleEvent(event) {
    const data = event.data || {};

    if (event.type === "booking.created") {
        console.log("NEW BOOKING EVENT:", JSON.stringify(data));
        saveBooking(data);
    }


    else if (event.type === "booking.changed") {
        saveBooking(data);

        if (!bookings.has(data.booking_id)) {
            await refreshBookings();
        }
    }


    else if (event.type === "booking.cancelled") {
        const booking = bookings.get(data.booking_id);

        if (booking) {
            booking.status = "cancelled";
        }

        console.log("Booking cancelled:", data.booking_id);
    }

    else if (event.type === "guest.arrived") {
        await handleArrival(event);
    }

    else if (event.type === "guest.checked_out") {
        addCleaning(data.room);
    }

    else if (event.type === "message.received") {
        await handleMessage(event);
    }

    else if (event.type === "cleaning.finished") {
        cleaningStarted.delete(String(data.room));
        console.log("Cleaning finished:", data.room);
    }

    else if (event.type === "repair.finished") {
        repairBusy = false;
        console.log("Repair finished:", data.room);
    }

    else if (event.type === "notice") {
        await handleNotice(data.text);
    }
}

// Main program
async function checkHotel() {
    console.log("Hotel automation started...");

    await refreshBookings();

    while (true) {
        try {
            const res = await request(
                "get",
                `/events?after=${lastEventId}`
            );

            const events = getList(res.data, "events");

            for (const event of events) {
                const id = event.event_id;

                if (
                    id !== undefined &&
                    handledEvents.has(id)
                ) {
                    continue;
                }

                await handleEvent(event);

                if (id !== undefined) {
                    handledEvents.add(id);
                    lastEventId = Math.max(
                        lastEventId,
                        Number(id)
                    );
                }
            }

            // Respect server-provided event cursor
            const next = res.data.next_after;

            if (next !== undefined) {
                lastEventId = Math.max(
                    lastEventId,
                    Number(next)
                );
            }
            for (const bookingId of pendingArrivals.keys()) {
                await tryPendingArrival(bookingId);
            }
            await manageCleaning();
            await manageRepair();

            // Retry moving guests if a notice move was unsuccessful
            if (noticeActive) {
                await moveNoticeGuests();
            }

        } catch (error) {
            if (error.message === "HOTEL_DAY_OVER") {
                console.log("Hotel day finished!");
                break;
            }

            console.log("Checking again:", error.message);
        }

        await sleep(2500);
    }

    console.log("Hotel automation stopped.");
}

checkHotel().catch(error => {
    console.log("Program stopped:", error.message);
});

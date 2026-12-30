
require("dotenv").config();
const axios = require("axios");

const api = axios.create({
    baseURL: process.env.HOTEL_API,
    headers: {
        Authorization: `Bearer ${process.env.HOTEL_KEY}`,
        "Content-Type": "application/json"
    },
    timeout: 15000
});

let lastEventId = 0;
let repairBusy = false;

const processedEvents = new Set();
const repliedMessages = new Set();
const cleaningQueue = [];
const repairQueue = [];
const cleaningStarted = new Set();

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function getList(data, key) {
    if (Array.isArray(data)) return data;
    if (Array.isArray(data?.[key])) return data[key];
    return [];
}

function roomRank(room) {
    const digit = Number(String(room).slice(-1));

    if (digit === 5) return 3;
    if (digit === 3 || digit === 4) return 2;
    return 1;
}

function typeRank(type) {
    const value = String(type || "").toLowerCase();

    if (value.includes("family")) return 3;
    if (value.includes("double")) return 2;
    if (value.includes("single")) return 1;

    return 0;
}

async function getRooms() {
    const res = await api.get("/rooms");
    return getList(res.data, "rooms");
}

async function getBookings() {
    const res = await api.get("/bookings");
    return getList(res.data, "bookings");
}

async function assignRoom(bookingId, room) {
    await api.post("/assign", {
        booking_id: bookingId,
        room
    });

    console.log("Room assigned:", room);
}

async function handleArrival(event) {
    const bookingId = event.data.booking_id;

    const [rooms, bookings] = await Promise.all([
        getRooms(),
        getBookings()
    ]);

    const booking = bookings.find(
        b => b.booking_id === bookingId
    );

    if (!booking) {
        console.log("Booking not found:", bookingId);
        return;
    }

    if (booking.room) {
        console.log("Guest already has a room:", booking.room);
        return;
    }

    const requiredRank = typeRank(booking.room_type);

    const availableRooms = rooms.filter(room => {
        const number = Number(room.room);
        const floor = Number(room.floor || Math.floor(number / 100));
        const comment = String(booking.comment || "").toLowerCase();

        if (room.occupied_by || room.clean !== true || room.cleaner_inside) {
            return false;
        }

        if (roomRank(number) < requiredRank) return false;
        if (booking.step_free && floor !== 1) return false;

        if (comment.includes("ground floor") && floor !== 1) return false;
        if (comment.includes("first floor") && floor !== 1) return false;

        return true;
    });

    availableRooms.sort((a, b) => {
        return Number(a.room) - Number(b.room);
    });

    if (availableRooms.length === 0) {
        console.log("No suitable room:", booking.guest);
        return;
    }

    await assignRoom(bookingId, availableRooms[0].room);
}

async function addCleaning(room) {
    if (!room || cleaningQueue.includes(room) || cleaningStarted.has(room)) {
        return;
    }

    cleaningQueue.push(room);
}

async function manageCleaning() {
    const rooms = await getRooms();

    let activeCleaners = rooms.filter(
        room => room.cleaner_inside
    ).length;

    for (const room of rooms) {
        if (
            room.clean === false &&
            !room.occupied_by &&
            !room.cleaner_inside
        ) {
            await addCleaning(room.room);
        }
    }

    while (activeCleaners < 2 && cleaningQueue.length > 0) {
        const room = cleaningQueue[0];

        const roomInfo = rooms.find(
            r => String(r.room) === String(room)
        );

        if (!roomInfo || roomInfo.occupied_by || roomInfo.cleaner_inside) {
            cleaningQueue.shift();
            continue;
        }

        try {
            await api.post("/clean", { room });

            cleaningQueue.shift();
            cleaningStarted.add(room);
            activeCleaners++;

            console.log("Cleaning started:", room);

        } catch (error) {
            break;
        }
    }
}

async function addRepair(room) {
    if (room && !repairQueue.includes(room)) {
        repairQueue.push(room);
    }
}

async function manageRepair() {
    if (repairBusy || repairQueue.length === 0) return;

    const room = repairQueue[0];

    try {
        await api.post("/repair", { room });

        repairQueue.shift();
        repairBusy = true;

        console.log("Repair requested:", room);

    } catch (error) {
        return;
    }
}

async function handleMessage(event) {
    const message = event.data;
    const messageId = message.message_id;

    if (!messageId || repliedMessages.has(messageId)) return;

    const guestText = String(message.text || "").toLowerCase();

    let answer = "Thank you for informing us. Our team will look into this and help you shortly.";
    let topics = ["question"];
    let escalate = false;

    if (
        guestText.includes("refund") ||
        guestText.includes("money back")
    ) {
        topics = ["refund"];
        escalate = true;
        answer = "I understand your concern. I have forwarded your request to our manager for review.";
    }
    else if (
        guestText.includes("fire") ||
        guestText.includes("smoke") ||
        guestText.includes("unsafe") ||
        guestText.includes("danger") ||
        guestText.includes("hurt") ||
        guestText.includes("water leak") ||
        guestText.includes("flood")
    ) {
        topics = ["safety"];
        escalate = true;
        answer = "Thank you for reporting this. I am escalating it to our team immediately.";
    }
    else if (guestText.includes("noise")) {
        topics = ["noise"];
        answer = "Sorry for the disturbance. We will look into this and try to resolve it.";
    }
    else if (
        guestText.includes("broken") ||
        guestText.includes("not working") ||
        guestText.includes("does not work") ||
        guestText.includes("stopped working")
    ) {
        topics = ["room_problem"];
        answer = "Thank you for reporting this. We will arrange a maintenance check.";

        const bookings = await getBookings();
        const booking = bookings.find(
            b => b.booking_id === message.booking_id
        );

        if (booking?.room) {
            await addRepair(booking.room);
        }
    }
    else if (
        guestText.includes("lost") ||
        guestText.includes("missing item")
    ) {
        topics = ["lost_property"];
        answer = "Thank you for informing us. Our team will check and help you locate your item.";
    }
    else if (guestText.includes("late arrival")) {
        topics = ["late_arrival"];
    }
    else if (guestText.includes("early check")) {
        topics = ["early_checkin"];
    }

    try {
        await api.post("/reply", {
            message_id: messageId,
            text: answer,
            topics,
            escalate
        });

        repliedMessages.add(messageId);
        console.log("Replied to guest:", messageId);

    } catch (error) {
        const errorText = JSON.stringify(error.response?.data || "");

        if (errorText.toLowerCase().includes("already has a reply")) {
            repliedMessages.add(messageId);
        } else {
            throw error;
        }
    }
}

async function handleEvent(event) {
    const data = event.data || {};

    if (event.type === "guest.arrived") {
        await handleArrival(event);
    }

    else if (event.type === "guest.checked_out") {
        await addCleaning(data.room);
    }

    else if (event.type === "message.received") {
        await handleMessage(event);
    }

    else if (event.type === "cleaning.finished") {
        cleaningStarted.delete(data.room);
    }

    else if (event.type === "repair.finished") {
        repairBusy = false;
    }

    else if (event.type === "booking.cancelled") {
        console.log("Booking cancelled:", data.booking_id);
    }

    else if (event.type === "notice") {
        console.log("IMPORTANT NOTICE:", data.text);
    }
}

async function checkHotel() {
    console.log("Hotel automation started...");

    while (true) {
        try {
            const res = await api.get(`/events?after=${lastEventId}`);

            const events = getList(res.data, "events");

            for (const event of events) {
                const eventId = event.event_id;

                if (eventId !== undefined && processedEvents.has(eventId)) {
                    continue;
                }

                await handleEvent(event);

                if (eventId !== undefined) {
                    processedEvents.add(eventId);
                    lastEventId = eventId;
                }
            }

            const nextAfter = res.data.next_after ?? res.data.next_cursor;

            if (nextAfter !== undefined) {
                lastEventId = nextAfter;
            }

            await manageCleaning();
            await manageRepair();

        } catch (error) {
            console.log(
                "Checking again...",
                error.response?.data || error.message
            );
        }

        await sleep(5000);
    }
}

checkHotel();

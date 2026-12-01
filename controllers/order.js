// src/controllers/order.js
import crypto from 'crypto';
import Order, { calculateOrderTotal, addWorkingDays } from '../models/order.js';
import User from '../models/user.js';
import Notification from '../models/notification.js';
import { sendEmail } from '../utils/email.js';
import { scheduleOrderNotifications, cancelOrderNotifications } from '../utils/notificationScheduler.js';
import { notifyUser, broadcastNotification } from '../utils/notifyUsers.js';
import { getTransportFeeFromIwoRoad } from '../utils/transportFee.js';
import dotenv from 'dotenv';
dotenv.config();

const ADMIN_EMAIL = process.env.ADMIN_EMAIL;

// ── Cancellation reasons the client UI is allowed to send ─────────────────────
// Keep this in sync with CANCEL_REASONS in the Orders.jsx frontend.
const CANCEL_REASONS = [
  'Ordered by mistake',
  'Found a better price elsewhere',
  'Changed my mind',
  'Other',
];

const MAX_DELIVERY_NOTES_LENGTH = 500;
const MAX_RECIPIENT_LABEL_LENGTH = 80;
const MAX_ITEMS_PER_GROUP = 10;

// Paystack transaction statuses that mean "not finished yet" — the money may
// still land (bank transfer / USSD), so these must NOT be treated as failures.
const PAYSTACK_IN_FLIGHT_STATUSES = ['pending', 'ongoing', 'processing', 'queued'];
// Statuses that mean the payment definitely did not go through.
const PAYSTACK_FAILED_STATUSES = ['failed', 'reversed'];

const PAYMENT_PENDING_MESSAGE =
  'Your payment is still being processed. We will confirm it automatically once it goes through.';

// ── Shared helpers ─────────────────────────────────────────────────────────────

const buildDeliverySnapshot = (user, deliveryNotes) => ({
  phone:   user.phone.trim(),
  address: user.address.trim(),
  location: (user.location?.lat != null && user.location?.lng != null)
    ? { lat: user.location.lat, lng: user.location.lng }
    : { lat: null, lng: null },
  notes: typeof deliveryNotes === 'string'
    ? deliveryNotes.trim().slice(0, MAX_DELIVERY_NOTES_LENGTH)
    : '',
});

// Each item needs EITHER a real saved measurement OR a chosen body build
// (measurementRequested + requestedSize) — the two are alternatives, not
// both required.
const validateOrderItem = (item) => {
  if (!item || typeof item !== 'object') return 'Invalid order item.';
  if (!item.style || !item.material) return 'Each item requires a style and a material.';

  const hasRealMeasurement = !!item.measurements;
  const hasBodyBuild       = !!(item.measurementRequested && item.requestedSize);

  if (!hasRealMeasurement && !hasBodyBuild) {
    return 'Each item requires a saved measurement or a chosen body build.';
  }
  return null;
};

async function verifyPaystackTransaction(reference) {
  const paystackRes = await fetch(
    `https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`,
    {
      headers: { Authorization: `Bearer ${process.env.PAYSTACK_SECRET_KEY}` },
      signal:  AbortSignal.timeout(10_000),
    }
  );
  if (!paystackRes.ok) {
    const err = new Error('Could not reach payment gateway.');
    err.gatewayUnreachable = true;
    throw err;
  }
  return paystackRes.json();
}

const formatDeliveryLabel = (date) =>
  date.toLocaleDateString('en-US', {
    weekday: 'long', year: 'numeric', month: 'long', day: 'numeric',
  });

// Emails the admin about a payment that needs a human (e.g. money received
// for an order that was cancelled in the meantime, or an amount mismatch).
async function alertAdminPaymentIssue(subject, lines) {
  console.error(`[payments] ${subject}`, lines.join(' | '));
  try {
    await sendEmail({
      to:      ADMIN_EMAIL,
      subject: `⚠️ ${subject}`,
      html:    `<h2>${subject}</h2>${lines.map(l => `<p>${l}</p>`).join('')}`,
    });
  } catch (emailErr) {
    // alert email failed; the issue has already been logged above
  }
}

// ── Mark orders paid (atomic) ──────────────────────────────────────────────────
// Used by the browser-triggered verify endpoints AND the Paystack webhook.
// Each order is claimed with a conditional update, so if both paths run at
// the same time only ONE of them wins and sends notifications/emails — the
// other gets back an empty array. Returns the orders THIS call marked paid.
// (Uses findOneAndUpdate, so any pre-save hooks on the Order model don't run.)
async function claimPaidOrders(orders, reference) {
  const deliveryDate     = addWorkingDays(new Date(), 7);
  const isMultiRecipient = orders.length > 1;
  const claimed          = [];

  for (let i = 0; i < orders.length; i++) {
    const order = orders[i];

    const set = {
      paymentStatus:         'paid',
      paymentReference:      isMultiRecipient ? `${reference}-item${i + 1}` : reference,
      groupPaymentReference: reference,
      status:                'in-progress',
      expectedDeliveryDate:  deliveryDate,
    };
    if (order.measurementRequest?.requested) {
      set['measurementRequest.paid'] = true;
    }

    const updated = await Order.findOneAndUpdate(
      { _id: order._id, paymentStatus: { $ne: 'paid' }, status: { $ne: 'cancelled' } },
      { $set: set },
      { new: true }
    );
    if (updated) claimed.push(updated);
  }

  return claimed;
}

// ── Notifications + emails + scheduling after a successful payment ────────────
// Takes the orders returned by claimPaidOrders. Orders with an orderGroupId
// get the combined group emails; legacy single orders get the single-order
// emails (including the measurement-service notes).
async function sendPaidSideEffects({ orders, reference, io }) {
  const first         = orders[0];
  const isGroup       = !!first.orderGroupId;
  const isMulti       = orders.length > 1;
  const groupTotal    = orders.reduce((sum, o) => sum + o.totalPrice, 0);
  const deliveryLabel = formatDeliveryLabel(first.expectedDeliveryDate);
  const feeOf         = (o) => o.transportFee || 0;

  try {
    await notifyUser(io, first.user.toString(), {
      title:   'Payment Confirmed! 🎉',
      message: isMulti
        ? `Your order for ${orders.length} people is now in progress. Expected delivery: ${deliveryLabel}.`
        : `Your order for "${first.style?.title}" is now in progress. Expected delivery: ${deliveryLabel}.`,
      type:     'success',
      category: 'order',
    });
  } catch (notifyErr) {
    // in-app notification failed; payment itself is already confirmed
  }

  try {
    const admins = await User.find({ isAdmin: true }, '_id');
    if (admins.length > 0) {
      await broadcastNotification(
        io,
        admins.map(a => a._id),
        {
          title:   '💳 New Paid Order',
          message: isMulti
            ? `${first.customerName} paid for ${orders.length} item(s). Delivery: ${deliveryLabel}.`
            : `${first.customerName} paid for "${first.style?.title}". Delivery: ${deliveryLabel}.`,
          type:     'success',
          category: 'order',
        }
      );
    }
  } catch (notifyErr) {
    // admin notification failed; payment itself is already confirmed
  }

  if (!isGroup) {
    // ── Legacy single order ──────────────────────────────────────────────────
    const order        = first;
    const itemOnlyCost = order.totalPrice - feeOf(order);

    try {
      await sendEmail({
        to:      order.customerEmail,
        subject: 'Payment Successful! Your Order is Confirmed',
        html: `
          <h2>Payment Successful!</h2>
          <p>Dear ${order.customerName},</p>
          <p>Your payment for <strong>${order.style?.title}</strong> (Order ID: ${order._id})
             of ₦${order.totalPrice.toLocaleString()} has been received.</p>
          <p>Item cost: ₦${itemOnlyCost.toLocaleString()}<br>
             Delivery fee: ₦${feeOf(order).toLocaleString()}</p>
          ${order.measurementRequest?.requested
            ? `<p>📏 You requested our measurement service. A tailor will contact you within 24 hours.</p>`
            : ''}
          <p>Expected delivery: <strong>${deliveryLabel}</strong>.</p>
          <p>Transaction Reference: ${reference}</p>
          <p>You can download your receipt from the Orders page in your account.</p>
        `,
      });
    } catch (emailErr) {
      // customer email failed; payment itself is already confirmed
    }

    try {
      await sendEmail({
        to:      ADMIN_EMAIL,
        subject: `New Paid Order: ${order._id}`,
        html: `
          <h2>New Paid Order</h2>
          <p>Order ID: ${order._id}</p>
          <p>Customer: ${order.customerName} (${order.customerEmail})</p>
          <p>Item: ${order.style?.title}</p>
          <p>Total: ₦${order.totalPrice.toLocaleString()} (delivery fee: ₦${feeOf(order).toLocaleString()}${order.transportDistanceKm != null ? `, ~${order.transportDistanceKm.toFixed(1)}km from Iwo Road` : ''})</p>
          <p>Payment Reference: ${reference}</p>
          <p>Delivering to: ${order.delivery?.address || 'N/A'} (${order.delivery?.phone || 'N/A'})</p>
          ${order.delivery?.notes ? `<p>Landmark/notes: ${order.delivery.notes}</p>` : ''}
          ${order.delivery?.location?.lat != null
            ? `<p><a href="https://www.google.com/maps?q=${order.delivery.location.lat},${order.delivery.location.lng}">Open delivery pin in Google Maps</a></p>`
            : ''}
          ${order.measurementRequested
            ? `<p>👤 Customer used the body-build picker (${order.requestedSize || 'size not set'}) — no real measurement on file. Tailor to confirm before cutting.</p>`
            : ''}
          ${order.measurementRequest?.requested
            ? `<p>⚠️ <strong>ACTION REQUIRED:</strong> Customer paid for measurement service. Please schedule a tailor visit.</p>`
            : ''}
        `,
      });
    } catch (emailErr) {
      // admin email failed; payment itself is already confirmed
    }
  } else {
    // ── Group order (one or many items) ──────────────────────────────────────
    // Each item's prorated delivery share is stripped out of its display
    // price, and the combined fee is shown once below the list instead.
    const itemListHtml = orders.map(o => {
      const buildNote    = o.measurementRequested ? ` (body build: ${o.requestedSize || 'n/a'})` : '';
      const itemOnlyCost = o.totalPrice - feeOf(o);
      return `<li>${o.style?.title}${o.recipientLabel ? ` — for ${o.recipientLabel}` : ''}${buildNote} (₦${itemOnlyCost.toLocaleString()})</li>`;
    }).join('');

    const combinedTransportFee = orders.reduce((sum, o) => sum + feeOf(o), 0);
    const combinedDistanceKm   = first.transportDistanceKm ?? null;

    try {
      await sendEmail({
        to:      first.customerEmail,
        subject: 'Payment Successful! Your Order is Confirmed',
        html: `
          <h2>Payment Successful!</h2>
          <p>Dear ${first.customerName},</p>
          <p>Your payment of ₦${groupTotal.toLocaleString()} for the following item(s) has been received:</p>
          <ul>${itemListHtml}</ul>
          <p>Delivery fee: ₦${combinedTransportFee.toLocaleString()}</p>
          <p>Expected delivery: <strong>${deliveryLabel}</strong>.</p>
          <p>Transaction Reference: ${reference}</p>
          <p>You can view all items from the Orders page in your account.</p>
        `,
      });
    } catch (emailErr) {
      // customer email failed; payment itself is already confirmed
    }

    try {
      await sendEmail({
        to:      ADMIN_EMAIL,
        subject: `New Paid Order Group: ${first.orderGroupId}`,
        html: `
          <h2>New Paid Order (${orders.length} item${orders.length > 1 ? 's' : ''})</h2>
          <p>Customer: ${first.customerName} (${first.customerEmail})</p>
          <ul>${itemListHtml}</ul>
          <p>Total: ₦${groupTotal.toLocaleString()}</p>
          <p>Delivery fee: ₦${combinedTransportFee.toLocaleString()}${combinedDistanceKm != null ? ` (~${combinedDistanceKm.toFixed(1)}km from Iwo Road)` : ''}</p>
          <p>Payment Reference: ${reference}</p>
          <p>Delivering to: ${first.delivery?.address || 'N/A'} (${first.delivery?.phone || 'N/A'})</p>
          ${first.delivery?.notes ? `<p>Landmark/notes: ${first.delivery.notes}</p>` : ''}
          ${first.delivery?.location?.lat != null
            ? `<p><a href="https://www.google.com/maps?q=${first.delivery.location.lat},${first.delivery.location.lng}">Open delivery pin in Google Maps</a></p>`
            : ''}
        `,
      });
    } catch (emailErr) {
      // admin email failed; payment itself is already confirmed
    }
  }

  for (const order of orders) {
    if (order.orderType === 'Online') {
      try {
        await scheduleOrderNotifications(order);
      } catch (schedErr) {
        // scheduling failed for this item; payment itself is already confirmed
      }
    }
  }
}

// ── POST /api/orders ──────────────────────────────────────────────────────────
// Single-item order creation. Kept for a lone customer ordering for
// themselves; a family/multi-person checkout should use createOrderGroup
// below instead. orderGroupId is left null here.
export const createOrder = async (req, res) => {
  try {
    const {
      style, material, measurements, notes, deliveryNotes,
      paymentChannel, recipientLabel, measurementRequested, requestedSize,
    } = req.body;

    const itemError = validateOrderItem({ style, material, measurements, measurementRequested, requestedSize });
    if (itemError) {
      return res.status(400).json({ message: itemError });
    }

    const user = await User.findById(req.user.id);
    if (!user) {
      return res.status(404).json({ message: 'User not found.' });
    }

    // ── Delivery info must exist on the profile before an order can be placed.
    // It's snapshotted onto the order below so a later profile edit can
    // never silently change where an already-placed order ships to.
    if (!user.phone || !user.phone.trim()) {
      return res.status(400).json({
        message: 'Please add a phone number to your profile before placing an order — it\'s how our rider confirms delivery.',
      });
    }
    if (!user.address || !user.address.trim()) {
      return res.status(400).json({
        message: 'Please add a delivery address to your profile before placing an order.',
      });
    }
    // A GPS pin is required to price delivery. Checked separately
    // from address so the error message can point the customer at the
    // right fix (re-saving their pin, not retyping their address).
    if (user.location?.lat == null || user.location?.lng == null) {
      return res.status(400).json({
        message: 'Please save your delivery location (GPS pin) on your profile before placing an order — it\'s how we calculate your delivery fee.',
      });
    }

    // Transport fee. The util is ASYNC and needs the address (to detect the
    // state), so it must be awaited and passed user.address. It may throw an
    // error with status 400 (address has no state); the catch below honours it.
    const { distanceKm, fee: transportFee } = await getTransportFeeFromIwoRoad(
      user.location.lat,
      user.location.lng,
      user.address
    );

    const computedTotal = calculateOrderTotal(style, material) + transportFee;

    if (!Number.isFinite(computedTotal)) {
      return res.status(400).json({ message: 'Could not calculate the order total. Please check the style and material and try again.' });
    }

    const order = await Order.create({
      user:                 req.user.id,
      customerName:         user.name,
      customerEmail:        user.email,
      style,
      material,
      measurements:         measurements || null,
      notes:                notes || '',
      recipientLabel:       typeof recipientLabel === 'string' ? recipientLabel.trim().slice(0, MAX_RECIPIENT_LABEL_LENGTH) : '',
      measurementRequested: !!measurementRequested,
      requestedSize:        requestedSize || null,
      orderGroupId:         null,
      delivery:             buildDeliverySnapshot(user, deliveryNotes),
      totalPrice:           computedTotal,
      transportFee,
      transportDistanceKm:  distanceKm,
      orderType:            'Online',
      paymentChannel:       paymentChannel || 'card',
      status:               'pendingPayment',
      paymentStatus:        'unpaid',
      expectedDeliveryDate: null,
    });

    const io = req.app.get('io');
    await notifyUser(io, req.user.id, {
      title:    'Order Created',
      message:  `Your order for "${style.title}" has been placed. Complete payment to confirm it.`,
      type:     'info',
      category: 'order',
    });

    res.status(201).json({ message: 'Order created successfully.', order });
  } catch (err) {
    const status = err.status || err.statusCode || 500;
    res.status(status).json({ message: err.message || 'Server error' });
  }
};

// ── POST /api/orders/group ────────────────────────────────────────────────────
// Family / multi-person checkout: one shared delivery snapshot, one shared
// orderGroupId, one order document per person. Each item independently
// carries either a real saved measurement or a body-build choice.
export const createOrderGroup = async (req, res) => {
  try {
    const { items, deliveryNotes, paymentChannel } = req.body;

    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ message: 'At least one order item is required.' });
    }
    if (items.length > MAX_ITEMS_PER_GROUP) {
      return res.status(400).json({ message: `A single checkout can include at most ${MAX_ITEMS_PER_GROUP} items.` });
    }

    // Validate every item up front so we never create a partial group.
    for (const item of items) {
      const itemError = validateOrderItem(item);
      if (itemError) {
        return res.status(400).json({ message: itemError });
      }
    }

    const user = await User.findById(req.user.id);
    if (!user) {
      return res.status(404).json({ message: 'User not found.' });
    }

    if (!user.phone || !user.phone.trim()) {
      return res.status(400).json({
        message: 'Please add a phone number to your profile before placing an order — it\'s how our rider confirms delivery.',
      });
    }
    if (!user.address || !user.address.trim()) {
      return res.status(400).json({
        message: 'Please add a delivery address to your profile before placing an order.',
      });
    }
    if (user.location?.lat == null || user.location?.lng == null) {
      return res.status(400).json({
        message: 'Please save your delivery location (GPS pin) on your profile before placing an order — it\'s how we calculate your delivery fee.',
      });
    }

    const orderGroupId     = crypto.randomUUID();
    const sharedDelivery   = buildDeliverySnapshot(user, deliveryNotes);
    const isMultiRecipient = items.length > 1;

    // One combined transport fee for the whole group (single delivery, single
    // address), split across items so each order's totalPrice — and therefore
    // the sum Paystack is asked to verify — still adds up exactly. Any
    // rounding remainder goes to the first item.
    //
    // The util is ASYNC and needs the address; it may throw a 400 (address
    // has no state), which the catch below passes through to the client.
    // Do this BEFORE creating any orders so a failure never leaves a partial group.
    const { distanceKm, fee: transportFeeTotal } = await getTransportFeeFromIwoRoad(
      user.location.lat,
      user.location.lng,
      user.address
    );
    const perItemTransportFee = Math.floor(transportFeeTotal / items.length);
    const transportFeeRemainder = transportFeeTotal - (perItemTransportFee * items.length);

    // Compute every total first, so a bad style/material price is rejected
    // before any order document is written.
    const itemTotals = items.map((it, i) => {
      const itemTransportFee = perItemTransportFee + (i === 0 ? transportFeeRemainder : 0);
      return {
        itemTransportFee,
        totalPrice: calculateOrderTotal(it.style, it.material) + itemTransportFee,
      };
    });
    if (itemTotals.some(t => !Number.isFinite(t.totalPrice))) {
      return res.status(400).json({ message: 'Could not calculate the order total. Please check the styles and materials and try again.' });
    }

    const createdOrders = [];
    for (let i = 0; i < items.length; i++) {
      const { style, material, measurements, notes, recipientLabel, measurementRequested, requestedSize } = items[i];
      const { itemTransportFee, totalPrice } = itemTotals[i];

      const order = await Order.create({
        user:                 req.user.id,
        customerName:         user.name,
        customerEmail:        user.email,
        style,
        material,
        measurements:         measurements || null,
        notes:                notes || '',
        recipientLabel:       typeof recipientLabel === 'string' && recipientLabel.trim()
                                ? recipientLabel.trim().slice(0, MAX_RECIPIENT_LABEL_LENGTH)
                                : (isMultiRecipient ? `Person ${i + 1}` : ''),
        measurementRequested: !!measurementRequested,
        requestedSize:        requestedSize || null,
        orderGroupId,
        delivery:             sharedDelivery,
        totalPrice,
        transportFee:         itemTransportFee,
        transportDistanceKm:  distanceKm,
        orderType:            'Online',
        paymentChannel:       paymentChannel || 'card',
        status:               'pendingPayment',
        paymentStatus:        'unpaid',
        expectedDeliveryDate: null,
      });

      createdOrders.push(order);
    }

    const groupTotal = createdOrders.reduce((sum, o) => sum + o.totalPrice, 0);

    const io = req.app.get('io');
    await notifyUser(io, req.user.id, {
      title:   'Order Created',
      message: isMultiRecipient
        ? `Your order for ${createdOrders.length} people has been placed. Complete payment to confirm it.`
        : `Your order for "${createdOrders[0].style.title}" has been placed. Complete payment to confirm it.`,
      type:     'info',
      category: 'order',
    });

    res.status(201).json({
      message: 'Order created successfully.',
      orders:  createdOrders,
      orderGroupId,
      groupTotal,
    });
  } catch (err) {
    const status = err.status || err.statusCode || 500;
    res.status(status).json({ message: err.message || 'Server error' });
  }
};

// ── POST /api/orders/:id/pay ──────────────────────────────────────────────────
export const verifyOrderPayment = async (req, res) => {
  const orderId = req.params.id;

  try {
    const { reference } = req.body;

    if (!reference || typeof reference !== 'string') {
      return res.status(400).json({ message: 'Payment reference is required.' });
    }
    if (!/^[a-zA-Z0-9_-]{5,100}$/.test(reference)) {
      return res.status(400).json({ message: 'Invalid payment reference format.' });
    }

    const order = await Order.findById(orderId);
    if (!order) {
      return res.status(404).json({ message: 'Order not found.' });
    }

    if (order.user.toString() !== req.user.id.toString()) {
      return res.status(403).json({ message: 'Not authorised.' });
    }

    if (order.status === 'cancelled') {
      return res.status(400).json({ message: 'This order has been cancelled and can no longer be paid for.' });
    }

    if (order.paymentStatus === 'paid') {
      return res.status(409).json({ message: 'Order already paid.', order });
    }

    // ── Reference reuse check (checks both single-order and group references) ──
    const existingRefOrder = await Order.findOne({
      _id: { $ne: order._id },
      $or: [{ paymentReference: reference }, { groupPaymentReference: reference }],
    });
    if (existingRefOrder) {
      return res.status(400).json({
        message: 'This payment reference has already been used. Please contact support.',
      });
    }

    let paystackData;
    try {
      paystackData = await verifyPaystackTransaction(reference);
    } catch (fetchErr) {
      return res.status(502).json({ message: 'Payment gateway timeout. Please contact support.' });
    }

    const txnStatus = paystackData.data?.status;

    if (!paystackData.status || txnStatus !== 'success') {
      // Bank transfer / USSD payments can still be processing — that is NOT a
      // failure, so leave the order alone and let the client check again.
      if (PAYSTACK_IN_FLIGHT_STATUSES.includes(txnStatus)) {
        return res.status(202).json({ pending: true, message: PAYMENT_PENDING_MESSAGE });
      }
      if (PAYSTACK_FAILED_STATUSES.includes(txnStatus)) {
        await Order.updateOne(
          { _id: order._id, paymentStatus: { $ne: 'paid' } },
          { $set: { paymentStatus: 'failed' } }
        );
      }
      return res.status(400).json({
        message: 'Payment not successful. Please try again or contact support.',
      });
    }

    const amountPaidKobo = paystackData.data.amount;
    const expectedKobo   = Math.round(order.totalPrice * 100);

    if (amountPaidKobo !== expectedKobo) {
      await Order.updateOne(
        { _id: order._id, paymentStatus: { $ne: 'paid' } },
        { $set: { paymentStatus: 'failed' } }
      );
      return res.status(400).json({
        message:
          `Payment amount mismatch. Expected ₦${order.totalPrice.toLocaleString()}, ` +
          `received ₦${(amountPaidKobo / 100).toLocaleString()}. ` +
          `Please contact support with reference: ${reference}.`,
      });
    }

    const claimed = await claimPaidOrders([order], reference);
    if (claimed.length === 0) {
      // The webhook (or a parallel request) got there first.
      const fresh = await Order.findById(orderId);
      if (fresh?.paymentStatus === 'paid') {
        return res.status(409).json({ message: 'Order already paid.', order: fresh });
      }
      return res.status(400).json({ message: 'This order can no longer be paid for. Please contact support.' });
    }

    await sendPaidSideEffects({ orders: claimed, reference, io: req.app.get('io') });

    res.status(200).json({
      message: 'Payment verified. Order is now in progress.',
      order:   claimed[0],
    });

  } catch (err) {
    res.status(500).json({ message: err.message || 'Server error' });
  }
};

// ── POST /api/orders/group/:groupId/pay ───────────────────────────────────────
// Verifies one Paystack transaction against the combined total of every
// order sharing orderGroupId, then marks all of them paid together and
// sends one combined notification/email instead of one per person.
export const verifyGroupPayment = async (req, res) => {
  const { groupId } = req.params;

  try {
    const { reference } = req.body;

    if (!reference || typeof reference !== 'string') {
      return res.status(400).json({ message: 'Payment reference is required.' });
    }
    if (!/^[a-zA-Z0-9_-]{5,100}$/.test(reference)) {
      return res.status(400).json({ message: 'Invalid payment reference format.' });
    }

    const orders = await Order.find({ orderGroupId: groupId, user: req.user.id });
    if (orders.length === 0) {
      return res.status(404).json({ message: 'Order group not found.' });
    }

    if (orders.some(o => o.status === 'cancelled')) {
      return res.status(400).json({ message: 'One or more items in this order have been cancelled. Please contact support.' });
    }

    if (orders.every(o => o.paymentStatus === 'paid')) {
      return res.status(409).json({ message: 'This order has already been paid for.', orders });
    }

    const existingRefOrder = await Order.findOne({
      orderGroupId: { $ne: groupId },
      $or: [{ paymentReference: reference }, { groupPaymentReference: reference }],
    });
    if (existingRefOrder) {
      return res.status(400).json({
        message: 'This payment reference has already been used. Please contact support.',
      });
    }

    let paystackData;
    try {
      paystackData = await verifyPaystackTransaction(reference);
    } catch (fetchErr) {
      return res.status(502).json({ message: 'Payment gateway timeout. Please contact support.' });
    }

    const txnStatus = paystackData.data?.status;

    if (!paystackData.status || txnStatus !== 'success') {
      // Still processing (bank transfer / USSD) — not a failure.
      if (PAYSTACK_IN_FLIGHT_STATUSES.includes(txnStatus)) {
        return res.status(202).json({ pending: true, message: PAYMENT_PENDING_MESSAGE });
      }
      if (PAYSTACK_FAILED_STATUSES.includes(txnStatus)) {
        await Order.updateMany(
          { orderGroupId: groupId, paymentStatus: { $ne: 'paid' } },
          { $set: { paymentStatus: 'failed' } }
        );
      }
      return res.status(400).json({
        message: 'Payment not successful. Please try again or contact support.',
      });
    }

    const groupTotal     = orders.reduce((sum, o) => sum + o.totalPrice, 0);
    const amountPaidKobo = paystackData.data.amount;
    const expectedKobo   = Math.round(groupTotal * 100);

    if (amountPaidKobo !== expectedKobo) {
      await Order.updateMany(
        { orderGroupId: groupId, paymentStatus: { $ne: 'paid' } },
        { $set: { paymentStatus: 'failed' } }
      );
      return res.status(400).json({
        message:
          `Payment amount mismatch. Expected ₦${groupTotal.toLocaleString()}, ` +
          `received ₦${(amountPaidKobo / 100).toLocaleString()}. ` +
          `Please contact support with reference: ${reference}.`,
      });
    }

    const claimed = await claimPaidOrders(orders, reference);
    if (claimed.length === 0) {
      // The webhook (or a parallel request) got there first.
      const fresh = await Order.find({ orderGroupId: groupId, user: req.user.id });
      if (fresh.length > 0 && fresh.every(o => o.paymentStatus === 'paid')) {
        return res.status(409).json({ message: 'This order has already been paid for.', orders: fresh });
      }
      return res.status(400).json({ message: 'This order can no longer be paid for. Please contact support.' });
    }

    await sendPaidSideEffects({ orders: claimed, reference, io: req.app.get('io') });

    res.status(200).json({
      message: 'Payment verified. Order is now in progress.',
      orders:  claimed,
      groupTotal,
    });

  } catch (err) {
    res.status(500).json({ message: err.message || 'Server error' });
  }
};

// ── POST /api/webhooks/paystack ───────────────────────────────────────────────
// Paystack calls this server-to-server when a charge succeeds, so an order
// gets marked paid even if the customer never makes it back to the app (for
// example when "Return to merchant" opens Chrome instead of the installed
// PWA). Requirements:
//   • Mount it BEFORE express.json() with express.raw({ type: 'application/json' })
//     — the signature is computed over the raw body.
//   • No auth middleware: the x-paystack-signature header is the auth.
//   • Set the URL in Paystack Dashboard → Settings → API Keys & Webhooks.
export const paystackWebhook = async (req, res) => {
  try {
    const signature = req.headers['x-paystack-signature'];
    const rawBody   = req.body;

    if (!signature || !Buffer.isBuffer(rawBody)) {
      return res.sendStatus(400);
    }

    const expectedSig = crypto
      .createHmac('sha512', process.env.PAYSTACK_SECRET_KEY)
      .update(rawBody)
      .digest('hex');

    const sigBuf = Buffer.from(String(signature));
    const expBuf = Buffer.from(expectedSig);
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
      return res.sendStatus(401);
    }

    const event = JSON.parse(rawBody.toString('utf8'));
    if (event.event !== 'charge.success') {
      return res.sendStatus(200);
    }

    const txn       = event.data || {};
    const reference = txn.reference;
    const meta      = txn.metadata || {};
    const groupId   = typeof meta.group_id === 'string' && meta.group_id.length <= 100 ? meta.group_id : null;
    const orderId   = !groupId && typeof meta.order_id === 'string' && /^[a-f0-9]{24}$/i.test(meta.order_id)
      ? meta.order_id
      : null;

    if (!reference || !/^[a-zA-Z0-9_-]{5,100}$/.test(reference) || (!groupId && !orderId)) {
      return res.sendStatus(200); // not one of ours / nothing to match
    }

    const orders = groupId
      ? await Order.find({ orderGroupId: groupId })
      : await Order.find({ _id: orderId });

    if (orders.length === 0) {
      console.warn(`[payments] Webhook for unknown order/group (reference ${reference}).`);
      return res.sendStatus(200);
    }

    // Already confirmed (e.g. by the browser) — nothing to do.
    if (orders.every(o => o.paymentStatus === 'paid')) {
      return res.sendStatus(200);
    }

    // Money arrived for an order that was cancelled in the meantime.
    if (orders.some(o => o.status === 'cancelled')) {
      await alertAdminPaymentIssue('Payment received for a cancelled order', [
        `Customer: ${orders[0].customerName} (${orders[0].customerEmail})`,
        `Paystack reference: ${reference}`,
        `Amount: ₦${(txn.amount / 100).toLocaleString()}`,
        'The order was cancelled before the payment landed. A refund is likely needed.',
      ]);
      return res.sendStatus(200);
    }

    // The same payment reference must never be applied to two different orders.
    const refUsedElsewhere = await Order.findOne({
      _id: { $nin: orders.map(o => o._id) },
      $or: [{ paymentReference: reference }, { groupPaymentReference: reference }],
    });
    if (refUsedElsewhere) {
      console.warn(`[payments] Webhook reference ${reference} already used by another order.`);
      return res.sendStatus(200);
    }

    const expectedTotal = orders.reduce((sum, o) => sum + o.totalPrice, 0);
    const expectedKobo  = Math.round(expectedTotal * 100);

    if (txn.currency !== 'NGN' || txn.amount !== expectedKobo) {
      await alertAdminPaymentIssue('Payment amount mismatch (webhook)', [
        `Customer: ${orders[0].customerName} (${orders[0].customerEmail})`,
        `Paystack reference: ${reference}`,
        `Expected: ₦${expectedTotal.toLocaleString()} — received: ${(txn.amount / 100).toLocaleString()} ${txn.currency}`,
      ]);
      return res.sendStatus(200);
    }

    const claimed = await claimPaidOrders(orders, reference);

    // Tell Paystack we have it before doing the slower notification/email work.
    res.sendStatus(200);

    if (claimed.length > 0) {
      try {
        await sendPaidSideEffects({ orders: claimed, reference, io: req.app.get('io') });
      } catch (sideEffectErr) {
        console.error('[payments] Post-payment side effects failed:', sideEffectErr);
      }
    }
  } catch (err) {
    console.error('[payments] Paystack webhook error:', err);
    if (!res.headersSent) res.sendStatus(500); // non-200 makes Paystack retry
  }
};

// ── PATCH /api/orders/:id/cancel ───────────────────────────────────────────────
// Client-initiated cancellation. Distinct from admin's updateOrderStatus:
// this one is scoped to the order's owner, requires a reason, and ONLY works
// while the order is still unpaid. Once an order has been paid for, the
// customer can no longer cancel it (an admin can still change its status via
// updateOrderStatus). Scoped to a single order document even inside a group.
export const cancelOrder = async (req, res) => {
  const orderId = req.params.id;

  try {
    const { reason, customReason } = req.body;

    if (!reason || !CANCEL_REASONS.includes(reason)) {
      return res.status(400).json({
        message: `A valid cancellation reason is required. Allowed: ${CANCEL_REASONS.join(', ')}`,
      });
    }

    if (reason === 'Other' && (!customReason || !customReason.trim())) {
      return res.status(400).json({ message: 'Please tell us why you are cancelling.' });
    }

    const order = await Order.findById(orderId);
    if (!order) {
      return res.status(404).json({ message: 'Order not found.' });
    }

    if (order.user.toString() !== req.user.id.toString()) {
      return res.status(403).json({ message: 'Not authorised.' });
    }

    if (order.status === 'cancelled') {
      return res.status(409).json({ message: 'This order is already cancelled.', order });
    }

    if (order.status === 'completed') {
      return res.status(400).json({ message: 'Completed orders cannot be cancelled.' });
    }

    // Paid orders are locked — no customer-side cancellation.
    if (order.paymentStatus === 'paid') {
      return res.status(400).json({
        message: 'This order has already been paid for and can no longer be cancelled. Please contact support if you need help.',
      });
    }

    const finalReason = reason === 'Other' ? customReason.trim() : reason;

    order.status              = 'cancelled';
    order.cancellationReason  = finalReason;
    order.cancelledAt         = new Date();
    await order.save();

    cancelOrderNotifications(order._id.toString());

    try {
      const admins = await User.find({ isAdmin: true }, '_id');
      if (admins.length > 0) {
        const io = req.app.get('io');
        await broadcastNotification(
          io,
          admins.map(a => a._id),
          {
            title:    'Order Cancelled',
            message:  `${order.customerName} cancelled their order for "${order.style?.title}". Reason: ${finalReason}`,
            type:     'info',
            category: 'order',
          }
        );
      }
    } catch (notifyErr) {
      // admin notification failed; cancellation itself already succeeded above
    }

    res.status(200).json({ message: 'Order cancelled.', order });
  } catch (err) {
    res.status(500).json({ message: err.message || 'Server error' });
  }
};

// ── GET /api/orders ───────────────────────────────────────────────────────────
export const getUserOrders = async (req, res) => {
  try {
    const orders = await Order.find({ user: req.user.id }).sort({ createdAt: -1 });
    res.status(200).json(orders);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

// ── GET /api/orders/:id ───────────────────────────────────────────────────────
export const getOrderById = async (req, res) => {
  try {
    const order = await Order.findById(req.params.id);
    if (!order) return res.status(404).json({ message: 'Order not found.' });

    const isOwner = order.user.toString() === req.user.id.toString();
    if (!isOwner && !req.user.isAdmin) {
      return res.status(403).json({ message: 'Not authorised.' });
    }

    res.status(200).json({ order });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

// ── DELETE /api/orders/:id ────────────────────────────────────────────────────
// Customers can only delete orders they haven't paid for — otherwise this
// would be a backdoor around the "paid orders can't be cancelled" rule.
export const deleteOrder = async (req, res) => {
  try {
    const order = await Order.findOne({
      _id:  req.params.id,
      user: req.user.id,
    });

    if (!order) {
      return res.status(404).json({ message: 'Order not found or you do not have access to it.' });
    }

    if (order.paymentStatus === 'paid') {
      return res.status(400).json({
        message: 'This order has already been paid for and cannot be deleted. Please contact support if you need help.',
      });
    }

    await order.deleteOne();

    cancelOrderNotifications(order._id.toString());
    res.status(200).json({ message: 'Order deleted successfully.' });
  } catch (err) {
    res.status(500).json({ message: 'Failed to delete order.' });
  }
};

// ── Helpers ───────────────────────────────────────────────────────────────────
const formatOrderForAdminFrontend = (order) => ({
  _id:                  order._id,
  user:                 order.user
                          ? { _id: order.user._id, name: order.user.name, email: order.user.email }
                          : null,
  customerName:         order.customerName,
  customerEmail:        order.customerEmail,
  orderType:            order.orderType,
  orderGroupId:         order.orderGroupId,
  recipientLabel:       order.recipientLabel,
  status:               order.status,
  paymentStatus:        order.paymentStatus,
  totalPrice:           order.totalPrice,
  transportFee:         order.transportFee,
  transportDistanceKm:  order.transportDistanceKm,
  date:                 order.createdAt.toISOString().split('T')[0],
  notes:                order.notes,
  delivery:             order.delivery,
  style:                order.style,
  material:             order.material,
  measurements:         order.measurements,
  measurementRequested: order.measurementRequested,
  requestedSize:        order.requestedSize,
  measurementRequest:   order.measurementRequest,
  paymentReference:     order.paymentReference,
  createdAt:            order.createdAt,
  updatedAt:            order.updatedAt,
  expectedDeliveryDate: order.expectedDeliveryDate,
  cancellationReason:   order.cancellationReason,
  cancelledAt:          order.cancelledAt,
});

// ── GET /api/orders/admin/all ─────────────────────────────────────────────────
export const getAllOrdersAdmin = async (req, res) => {
  try {
    const orders = await Order.find({ paymentStatus: 'paid' })
      .sort({ createdAt: -1 })
      .populate('user', 'name email');
    res.status(200).json(orders);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

// ── GET /api/orders/admin ─────────────────────────────────────────────────────
export const getAdminOrders = async (req, res) => {
  try {
    const orders = await Order.find({ paymentStatus: 'paid' })
      .populate('user', 'name email')
      .sort({ createdAt: -1 });

    res.status(200).json({
      message: 'All orders retrieved successfully for admin',
      orders:  orders.map(formatOrderForAdminFrontend),
    });
  } catch (err) {
    res.status(500).json({ message: 'Failed to fetch all orders' });
  }
};

// ── GET /api/orders/admin/:id ─────────────────────────────────────────────────
export const getAdminOrderById = async (req, res) => {
  try {
    const order = await Order.findOne({ _id: req.params.id, paymentStatus: 'paid' })
      .populate('user', 'name email');

    if (!order) return res.status(404).json({ message: 'Order not found.' });

    res.status(200).json({
      message: 'Order retrieved successfully for admin',
      order:   formatOrderForAdminFrontend(order),
    });
  } catch (err) {
    res.status(500).json({ message: 'Failed to fetch order' });
  }
};

// ── PATCH /api/orders/:id/status ──────────────────────────────────────────────
export const updateOrderStatus = async (req, res) => {
  try {
    const { status } = req.body;
    const allowed    = ['in-progress', 'completed', 'cancelled', 'ready-for-pickup'];

    if (!allowed.includes(status)) {
      return res.status(400).json({ message: `Invalid status. Allowed: ${allowed.join(', ')}` });
    }

    const order = await Order.findById(req.params.id);
    if (!order) return res.status(404).json({ message: 'Order not found.' });

    if (order.paymentStatus !== 'paid') {
      return res.status(400).json({ message: 'Cannot update status of an unpaid order.' });
    }

    order.status = status;
    await order.save();

    const io = req.app.get('io');
    const statusMessages = {
      'completed':        { title: 'Order Delivered! 🎉',  message: `Your order for "${order.style?.title}" has been delivered. Thank you!`,          type: 'success' },
      'ready-for-pickup': { title: 'Ready for Pickup! 📦', message: `Your order for "${order.style?.title}" is ready for pickup.`,                    type: 'info'    },
      'cancelled':        { title: 'Order Cancelled',       message: `Your order for "${order.style?.title}" has been cancelled. Contact us for info.`, type: 'error'   },
      'in-progress':      { title: 'Order In Progress',     message: `Your order for "${order.style?.title}" is now being worked on.`,                  type: 'info'    },
    };

    const notifPayload = statusMessages[status];
    if (notifPayload) {
      await notifyUser(io, order.user.toString(), { ...notifPayload, category: 'order' });
    }

    if (['completed', 'cancelled'].includes(status)) {
      cancelOrderNotifications(order._id.toString());
    }

    res.status(200).json({ message: `Order status updated to "${status}".`, order });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

// ── PUT /api/orders/admin/:id ─────────────────────────────────────────────────
export const updateOrderAdmin = async (req, res) => {
  try {
    const { id }  = req.params;
    const updates = req.body;

    // ── Field allowlist — financial fields cannot be changed via this endpoint.
    // paymentStatus, totalPrice, paymentReference require a separate
    // high-friction endpoint with re-authentication. This prevents a compromised
    // admin account from silently marking orders as paid.
    const ALLOWED_FIELDS = new Set(['status', 'notes', 'expectedDeliveryDate']);
    const safeUpdates = {};
    for (const [key, value] of Object.entries(updates)) {
      if (ALLOWED_FIELDS.has(key)) safeUpdates[key] = value;
    }

    if (Object.keys(safeUpdates).length === 0) {
      return res.status(400).json({ message: 'No valid fields to update.' });
    }

    const existingOrder = await Order.findOne({ _id: id, paymentStatus: 'paid' });
    if (!existingOrder) {
      return res.status(404).json({ message: 'Order not found.' });
    }

    const originalStatus = existingOrder.status;

    const flatUpdates = {};
    for (const [key, value] of Object.entries(safeUpdates)) {
      if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
        for (const [subKey, subValue] of Object.entries(value)) {
          flatUpdates[`${key}.${subKey}`] = subValue;
        }
      } else {
        flatUpdates[key] = value;
      }
    }

    const updatedOrder = await Order.findByIdAndUpdate(
      id,
      { $set: flatUpdates },
      { new: true, runValidators: true }
    ).populate('user', 'name email');

    if (!updatedOrder) {
      return res.status(404).json({ message: 'Order not found after update.' });
    }

    if (safeUpdates.status && originalStatus !== safeUpdates.status) {
      if (updatedOrder.user?._id) {
        await Notification.create({
          user:     updatedOrder.user._id,
          order:    updatedOrder._id,
          title:    `Order Status Updated: ${safeUpdates.status.toUpperCase()}`,
          message:  `Your order for "${updatedOrder.style?.title || 'your item'}" has been updated to '${safeUpdates.status}'.`,
          type:     'order_status',
          category: 'order',
        });
      }

      if (safeUpdates.status === 'completed' && updatedOrder.user?.email) {
        try {
          await sendEmail({
            to:      updatedOrder.user.email,
            subject: 'Your Order Has Been Completed!',
            html:    `<h2>Order Completed!</h2><p>Dear ${updatedOrder.user.name}, your order is ready!</p>`,
          });
        } catch (emailErr) {
          // completion email failed; status update itself already succeeded above
        }
      }

      if (['completed', 'cancelled'].includes(safeUpdates.status)) {
        cancelOrderNotifications(updatedOrder._id.toString());
      }
    }

    res.status(200).json({
      message: 'Order updated successfully by admin',
      order:   formatOrderForAdminFrontend(updatedOrder),
    });
  } catch (err) {
    res.status(500).json({ message: 'Failed to update order' });
  }
};

// ── DELETE /api/orders/admin/:id ──────────────────────────────────────────────
export const deleteOrderAdmin = async (req, res) => {
  try {
    const order = await Order.findOneAndDelete({ _id: req.params.id, paymentStatus: 'paid' });

    if (!order) {
      return res.status(404).json({ message: 'Order not found.' });
    }

    cancelOrderNotifications(req.params.id);

    if (order.user) {
      await Notification.create({
        user:     order.user,
        order:    order._id,
        title:    'Order Permanently Deleted',
        message:  `Your order for "${order.style?.title || 'your item'}" has been permanently deleted.`,
        type:     'order_status',
        category: 'order',
      });
    }

    res.status(200).json({ message: 'Order permanently deleted by admin.' });
  } catch (err) {
    res.status(500).json({ message: 'Failed to delete order' });
  }
};
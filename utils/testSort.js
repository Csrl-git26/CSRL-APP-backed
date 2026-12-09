import { AsyncLocalStorage } from 'node:async_hooks';

const orderContext = new AsyncLocalStorage();
export const withTestOrder = callback => orderContext.run(new Map(), callback);
export function setTestOrder(catalog) {
  const context = orderContext.getStore();
  if (!context) return;
  context.clear();
  for (const item of catalog) {
    if (item.stream !== 'NEET') continue;
    const time = new Date(item.firstResultUploadedAt || item.createdAt).getTime();
    if (Number.isFinite(time)) context.set(String(item.testId).toUpperCase(), 3000 + time);
  }
}
export function getNeetTestOrder(name) {
  const key = String(name || '').trim().toUpperCase();
  const baseline = ['NCT01', 'NCT02', 'NRT01', 'NAT01', 'NCT03', 'NRT02'];
  const index = baseline.indexOf(key === 'NA01' ? 'NAT01' : key);
  if (index >= 0) return 2000 + index;
  return orderContext.getStore()?.get(key);
}

export function getTestLogicalIndex(name) {
  if (!name) return -1;
  const uploadedOrder = getNeetTestOrder(name);
  if (uploadedOrder !== undefined) return uploadedOrder;
  const match = String(name).match(/^([A-Za-z\-]+)(\d+)(.*)$/);
  if (!match) return -1;
  
  const prefix = match[1].replace(/[^A-Za-z]/g, '').toUpperCase();
  const num = parseInt(match[2], 10);
  
  if (['MT', 'PT', 'NMT', 'MMT'].includes(prefix)) {
    return num * 10;
  }
  if (['CMT', 'JCT', 'NCT', 'MCT'].includes(prefix)) {
    return num * 20 + 5;
  }
  // Confirmed JEE sequence: CMT02, RMT01, CMT03.
  if (prefix === 'RMT' && num === 1) return 55;
  if (['FMT', 'NFT', 'MFT'].includes(prefix)) {
    return 1000 + num * 10;
  }
  return -1;
}

export function compareTestsAsc(a, b) {
  const nameA = String(a || '');
  const nameB = String(b || '');
  const idxA = getTestLogicalIndex(nameA);
  const idxB = getTestLogicalIndex(nameB);
  
  if (idxA !== -1 && idxB !== -1) {
    if (idxA !== idxB) return idxA - idxB;
  } else if (idxA !== -1) {
    return -1;
  } else if (idxB !== -1) {
    return 1;
  }
  return nameA.localeCompare(nameB, undefined, { numeric: true, sensitivity: 'base' });
}

export function compareTestsDesc(a, b) {
  return compareTestsAsc(b, a);
}


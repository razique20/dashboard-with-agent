import * as XLSX from 'xlsx';
import fs from 'fs';
const dir = process.argv[2];
const load = (f, opts={}) => { const wb = XLSX.read(fs.readFileSync(`${dir}/${f}`), opts); return XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], {defval:null, raw:true}); };
const R = load('Campaign Results.xlsx');
const C = load('Offer Catalog.xlsx');
const P = load('Campaign Response.xlsx');
const cnt = (arr, f) => { const m = new Map(); for (const x of arr) { const k = f(x); m.set(k, (m.get(k)||0)+1);} return m; };
const dupes = m => [...m].filter(([,v])=>v>1);
console.log('Results dup record_id', dupes(cnt(R,r=>r.record_id)).length, 'null ids', R.filter(r=>r.record_id==null).length);
console.log('Response dup record_id', dupes(cnt(P,r=>r.record_id)).length);
// mail_date raw types
console.log('mail_date types', [...cnt(R, r=>typeof r.mail_date)]);
console.log('sample raw dates', R.slice(0,5).map(r=>r.mail_date), R.filter(r=>typeof r.mail_date==='string').slice(0,10).map(r=>r.mail_date));
const toD = v => typeof v==='number' ? new Date(Math.round((v-25569)*86400000)) : new Date(v);
console.log('month counts (UTC from serial)', [...cnt(R, r=>{const d=toD(r.mail_date); return isNaN(d)? 'INVALID:'+r.mail_date : d.toISOString().slice(0,7);})].sort());
// fractional serials
console.log('frac serials', R.filter(r=>typeof r.mail_date==='number' && r.mail_date%1!==0).length);
// month boundary edge: dates near end of month
// segments
const segs = cnt(R, r=>r.segment===null?'<<NULL>>':JSON.stringify(r.segment));
console.log('segments raw', segs.size); console.log([...segs].sort((a,b)=>b[1]-a[1]));
console.log('list_source', [...cnt(R, r=>JSON.stringify(r.list_source))]);
// types of numeric
for (const k of ['mailed','net_pl','predicted_pl']) console.log(k, 'types', [...cnt(R, r=>typeof r[k])], 'neg', R.filter(r=>typeof r[k]==='number'&&r[k]<0).length);
console.log('non-numeric mailed/net_pl', R.filter(r=>typeof r.mailed!=='number'||typeof r.net_pl!=='number').slice(0,10));
console.log('mailed==0', R.filter(r=>r.mailed===0).length, 'mailed non-int', R.filter(r=>typeof r.mailed==='number'&&r.mailed%1!==0).length);
// catalog
const ck = cnt(C, c=>c.offer_code);
console.log('catalog dup offer_code', dupes(ck).length, dupes(ck).slice(0,10));
for (const [k] of dupes(ck).slice(0,8)) console.log(C.filter(c=>c.offer_code===k));
console.log('catalog codes with whitespace/case issues', C.filter(c=>typeof c.offer_code==='string' && c.offer_code!==c.offer_code.trim()).length, C.filter(c=>typeof c.offer_code==='string' && c.offer_code!==c.offer_code.toUpperCase()).length, 'null', C.filter(c=>c.offer_code==null).length);
console.log('results offer codes ws/case', R.filter(r=>typeof r.offer_code==='string' && r.offer_code!==r.offer_code.trim()).length, R.filter(r=>typeof r.offer_code==='string' && r.offer_code!==r.offer_code.toUpperCase()).length, 'null', R.filter(r=>r.offer_code==null).length);
const cset = new Set(C.map(c=>c.offer_code));
const cnorm = new Set(C.map(c=>String(c.offer_code).trim().toUpperCase()));
const um = R.filter(r=>!cset.has(r.offer_code));
const umN = R.filter(r=>!cnorm.has(String(r.offer_code).trim().toUpperCase()));
console.log('unmatched exact rows', um.length, 'mailed', um.reduce((s,r)=>s+r.mailed,0), 'net_pl', um.reduce((s,r)=>s+r.net_pl,0));
console.log('unmatched normalized rows', umN.length);
console.log('unmatched codes', [...cnt(um, r=>r.offer_code)].slice(0,30));
console.log('brands', [...cnt(C, c=>JSON.stringify(c.brand))]);
console.log('categories', [...cnt(C, c=>JSON.stringify(c.category))]);
// response
const pk = new Set(P.map(p=>p.record_id)); const rk = new Set(R.map(r=>r.record_id));
console.log('results w/o response', R.filter(r=>!pk.has(r.record_id)).length, 'response w/o results', P.filter(p=>!rk.has(p.record_id)).length);
let chanEqGross=0, chanEqNetPlusRef=0, gEq=0, salesEq=0, n=0;
for (const p of P){ n++; const ch=p.mail_orders+p.phone_orders+p.web_orders+p.unknown_orders; if(ch===p.gross_orders)chanEqGross++; if(p.net_orders+p.refund_orders===p.gross_orders)gEq++; if(Math.abs(p.gross_sales-p.refund_amount-p.net_sales)<0.02)salesEq++; }
console.log({n, chanEqGross, gEq, salesEq});
console.log('chan!=gross samples', P.filter(p=>p.mail_orders+p.phone_orders+p.web_orders+p.unknown_orders!==p.gross_orders).slice(0,5));
console.log('resp nulls', Object.keys(P[0]).map(k=>[k,P.filter(p=>p[k]==null).length]).filter(x=>x[1]));
const tot = k => R.reduce((s,r)=>s+(Number(r[k])||0),0);
console.log('TOTAL mailed', tot('mailed'), 'net_pl', tot('net_pl').toFixed(2), 'pred blank', R.filter(r=>r.predicted_pl==null).length);


let orders=[];
let pendingDeleteId=null;
const labels={pending:'في انتظار التأكيد',confirmed:'مؤكد',shipped:'تم الشحن',out_for_delivery:'خارج للتوصيل',delivered:'تم التسليم',returned:'مرتجع',cancelled:'ملغى'};
const boardStatuses=['pending','confirmed','shipped','out_for_delivery','delivered','returned'];
const toastEl=document.getElementById('toast');
function toast(msg){toastEl.textContent=msg;toastEl.classList.add('show');setTimeout(()=>toastEl.classList.remove('show'),2800)}
async function api(url,options={}){const response=await fetch(url,{headers:{'Content-Type':'application/json',...(options.headers||{})},...options});const data=await response.json().catch(()=>({}));if(!response.ok)throw new Error(data.error||'حدث خطأ في الاتصال بالخادم.');return data}
async function loadOrders(){try{const data=await api('/api/orders');orders=data.orders||[];render()}catch(e){toast(e.message)}}
function render(){
 const q=document.getElementById('search').value.trim().toLowerCase(),f=document.getElementById('statusFilter').value;
 const days=document.getElementById('dateFilter').value;
 const cutoff=days==='all'?null:Date.now()-Number(days)*24*60*60*1000;
 const filtered=orders.filter(o=>{
  const rawDate=o.createdAt||o.date||'';
  let timestamp=rawDate?Date.parse(rawDate):NaN;
  if(!Number.isFinite(timestamp)&&/^\d{1,2}\/\d{1,2}\/\d{4}$/.test(String(rawDate))){
   const [day,month,year]=String(rawDate).split('/').map(Number);
   timestamp=new Date(year,month-1,day,12,0,0).getTime();
  }
  const inDateRange=cutoff===null||(Number.isFinite(timestamp)&&timestamp>=cutoff);
  return inDateRange&&(f==='all'||(f==='returned'?(o.status==='returned'||o.status==='cancelled'):o.status===f))&&(`${o.id} ${o.name} ${o.phone}`.toLowerCase().includes(q));
 });
 boardStatuses.forEach(status=>{
  const list=document.getElementById('cards-'+status);list.innerHTML='';
  const items=filtered.filter(o=>status==='returned'?(o.status==='returned'||o.status==='cancelled'):o.status===status);
  document.getElementById('count-'+status).textContent=items.length;
  if(!items.length){list.innerHTML='<div class="empty" style="padding:22px 8px;font-size:12px">لا توجد طلبات</div>';return}
  items.forEach(o=>{
   const card=document.createElement('article');card.className='order-card';card.draggable=true;card.dataset.id=o.id;
   const options=boardStatuses.map(s=>`<option value="${s}" ${((status==='returned'&&(o.status==='returned'||o.status==='cancelled'))?s==='returned':o.status===s)?'selected':''}>${labels[s]}</option>`).join('');
   card.innerHTML=`<div class="order-card-top"><div class="order-card-top-actions"><button type="button" class="delete-order-btn" title="حذف من لوحة RIFNA فقط" aria-label="حذف الطلب ${escapeHtml(o.id)}">×</button><strong>${escapeHtml(o.id)}</strong></div><span class="order-card-amount">${Number(o.amount).toLocaleString('en-US')} DH</span></div><div class="order-card-name">${escapeHtml(o.name)}</div><div class="order-card-meta">${escapeHtml(o.phone)}<br>${o.source==='shopify'?'طلب Shopify':'طلب RIFNA'} · ${escapeHtml(o.date||'')}</div><select aria-label="تغيير حالة الطلب">${options}</select>`;
   card.addEventListener('dragstart',e=>{e.dataTransfer.setData('text/plain',o.id);card.classList.add('dragging')});
   card.addEventListener('dragend',()=>card.classList.remove('dragging'));
   card.querySelector('select').addEventListener('change',e=>changeStatus(o,e.target.value,e.target));
   card.querySelector('.delete-order-btn').addEventListener('click',e=>{e.stopPropagation();openDeleteModal(o)});
   list.appendChild(card);
  });
 });
 document.getElementById('resultCount').textContent=`عرض ${filtered.length} من ${orders.length} طلبات`;
 document.getElementById('totalStat').textContent=orders.length;
 document.getElementById('pendingStat').textContent=orders.filter(o=>o.status==='pending').length;
 document.getElementById('confirmedStat').textContent=orders.filter(o=>o.status==='confirmed').length;
 document.getElementById('cancelledStat').textContent=orders.filter(o=>o.status==='cancelled'||o.status==='returned').length;
 document.getElementById('confirmRate').textContent=(orders.length?Math.round(orders.filter(o=>['confirmed','shipped','out_for_delivery','delivered'].includes(o.status)).length/orders.length*100):0)+'%';
}
async function changeStatus(order,status,control){
 if(!order||order.status===status)return;
 if(control)control.disabled=true;
 try{const data=await api(`/api/orders/${encodeURIComponent(order.id)}/status`,{method:'PATCH',body:JSON.stringify({status})});Object.assign(order,data.order);render();toast(`تم نقل ${order.id} إلى: ${labels[status]||status}`)}
 catch(err){toast(err.message);if(control)control.value=order.status}
 finally{if(control)control.disabled=false}
}
document.querySelectorAll('.kanban-col').forEach(col=>{
 col.addEventListener('dragover',e=>{e.preventDefault();col.classList.add('drag-over')});
 col.addEventListener('dragleave',()=>col.classList.remove('drag-over'));
 col.addEventListener('drop',e=>{e.preventDefault();col.classList.remove('drag-over');const id=e.dataTransfer.getData('text/plain');const order=orders.find(o=>o.id===id);if(order)changeStatus(order,col.dataset.status)});
});
function escapeHtml(s){return String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))}
document.getElementById('search').addEventListener('input',render);document.getElementById('statusFilter').addEventListener('change',render);document.getElementById('dateFilter').addEventListener('change',render);
const deleteModal=document.getElementById('deleteModalBack');
function openDeleteModal(order){
 pendingDeleteId=order.id;
 document.getElementById('deleteModalText').textContent=`هل تريد حذف الطلب ${order.id} من لوحة RIFNA فقط؟ لن يتم حذف الطلب من Shopify.`;
 deleteModal.classList.add('show');
}
function closeDeleteModal(){deleteModal.classList.remove('show');pendingDeleteId=null}
document.getElementById('cancelDelete').addEventListener('click',closeDeleteModal);
deleteModal.addEventListener('click',e=>{if(e.target===deleteModal)closeDeleteModal()});
document.getElementById('confirmDelete').addEventListener('click',async()=>{
 if(!pendingDeleteId)return;
 const id=pendingDeleteId,button=document.getElementById('confirmDelete');
 button.disabled=true;
 try{
  await api(`/api/orders/${encodeURIComponent(id)}`,{method:'DELETE'});
  orders=orders.filter(o=>o.id!==id);
  closeDeleteModal();render();toast(`تم حذف ${id} من لوحة RIFNA فقط. بقي الطلب في Shopify.`);
 }catch(error){toast(error.message)}
 finally{button.disabled=false}
});
document.querySelectorAll('.nav button').forEach(b=>b.addEventListener('click',()=>{document.querySelectorAll('.nav button').forEach(x=>x.classList.remove('active'));b.classList.add('active');let v=b.dataset.view;['orders','reports','settings'].forEach(x=>document.getElementById(x+'View').hidden=x!==v);document.getElementById('pageTitle').textContent={orders:'لوحة تأكيد الطلبات',reports:'التقارير والإحصائيات',settings:'إعدادات الخدمة'}[v];document.getElementById('pageSub').textContent={orders:'تتبع الطلبات وحالة التأكيد في مكان واحد.',reports:'مؤشرات الأداء — بيانات محلية حالياً.',settings:'إعدادات الربط الأساسية لخدمة RIFNA Confirm.'}[v];document.getElementById('addBtn').style.display=v==='orders'?'':'none';document.getElementById('exportBtn').style.display=v==='orders'?'':'none'}));
const modal=document.getElementById('modalBack');document.getElementById('addBtn').onclick=()=>modal.classList.add('show');document.getElementById('closeModal').onclick=()=>modal.classList.remove('show');modal.addEventListener('click',e=>{if(e.target===modal)modal.classList.remove('show')});document.getElementById('saveOrder').onclick=async()=>{let name=document.getElementById('newName').value.trim(),phone=document.getElementById('newPhone').value.trim(),amount=Number(document.getElementById('newAmount').value);if(!name||!phone||amount<=0){toast('يرجى إدخال الاسم والهاتف ومبلغ صحيح.');return}const button=document.getElementById('saveOrder');button.disabled=true;try{const data=await api('/api/orders',{method:'POST',body:JSON.stringify({name,phone,amount})});orders.unshift(data.order);modal.classList.remove('show');document.getElementById('newName').value='';document.getElementById('newPhone').value='';document.getElementById('newAmount').value='';render();toast('تم حفظ الطلب بنجاح.')}catch(e){toast(e.message)}finally{button.disabled=false}};
// Dark mode: persist the user's choice and update the toggle label.
const themeBtn=document.getElementById('themeBtn');
function applyTheme(theme){
  const dark=theme==='dark';
  document.body.classList.toggle('dark',dark);
  themeBtn.textContent=dark?'☀️ الوضع النهاري':'🌙 الوضع الليلي';
  themeBtn.setAttribute('aria-pressed',String(dark));
}
let savedTheme='light';
try{savedTheme=localStorage.getItem('rifna-confirm-theme')||'light'}catch(e){}
applyTheme(savedTheme);
themeBtn.addEventListener('click',()=>{
  const next=document.body.classList.contains('dark')?'light':'dark';
  applyTheme(next);
  try{localStorage.setItem('rifna-confirm-theme',next)}catch(e){}
});
document.getElementById('exportBtn').onclick=()=>{let csv='Order,Customer,Phone,Amount,Status,Date\n'+orders.map(o=>[o.id,o.name,o.phone,o.amount,labels[o.status]||o.status,o.date].map(v=>'"'+String(v).replaceAll('"','""')+'"').join(',')).join('\n');let a=document.createElement('a');a.href=URL.createObjectURL(new Blob(['\ufeff'+csv],{type:'text/csv;charset=utf-8;'}));a.download='rifna-confirm-orders.csv';a.click();URL.revokeObjectURL(a.href);toast('تم تصدير بيانات الطلبات.')};
document.getElementById('settingsInfo').onclick=()=>toast('الخطوات التالية: ربط Shopify Webhooks ثم WhatsApp Cloud API.');
loadOrders();

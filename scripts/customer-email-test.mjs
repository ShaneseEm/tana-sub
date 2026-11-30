// One customer per email in an app (POST /v1/customers), against the running gateway:  node scripts/customer-email-test.mjs
await import("./patient-fetch.mjs"); // wait and retry when a limit answers 429 (sign-up is 10 a minute)
const GW=process.env.GW_URL??"http://127.0.0.1:8000";
const j=async(m,u,b,h={})=>{const r=await fetch(GW+u,{method:m,headers:{...(b?{"Content-Type":"application/json"}:{}),...h},body:b?JSON.stringify(b):undefined});return {s:r.status,d:await r.json().catch(()=>({}))}};
const {execFileSync}=await import("node:child_process");
const [staff]=execFileSync("node",["scripts/admin-cli.mjs","tokens"],{encoding:"utf8"}).trim().split(/\s+/);
const run=Date.now().toString(36); const {qaProduct}=await import("./qa-product.mjs"); const pid=await qaProduct(GW,staff); // its own product
async function appKey(tag){const tok=(await j("POST","/dev/api/signup",{email:`dup-${tag}-${run}@example.et`,name:"Dup Tester",organization:"Dup team "+tag,password:"Dup-tester-pw-123"})).d.token;
 const a=(await j("POST","/dev/api/apps",{name:`Dup ${tag} ${run}`,projectId:pid,purpose:"Testing one customer per email"},{Authorization:"Bearer "+tok})).d;
 await j("POST",`/admin/api/key-requests/${a.id}/approve`,{}, {Authorization:"Bearer "+staff});
 return {"X-API-Key":(await j("POST",`/dev/api/key-requests/${a.id}/reveal`,null,{Authorization:"Bearer "+tok})).d.key};}
const A=await appKey("a"), B=await appKey("b");
const email=`buyer-${run}@example.et`;
let failed=0; const ok=(c,w,x)=>{console.log((c?"PASS ":"FAIL ")+w+(c?"":"  -> "+JSON.stringify(x)));if(!c)failed++;};
const c1=await j("POST","/v1/customers",{externalKey:"u1-"+run,name:"Buyer",email},A); ok(c1.s===201,"first customer with this email is created",c1);
const c2=await j("POST","/v1/customers",{externalKey:"u2-"+run,name:"Buyer again",email},A); ok(c2.s===409&&c2.d.error?.code==="email_taken"&&c2.d.error.customerId===c1.d.id,"same email, new user id: refused (409), says which customer",c2);
const c3=await j("POST","/v1/customers",{externalKey:"u3-"+run,name:"Buyer",email:email.toUpperCase()},A); ok(c3.s===409,"same email in CAPITALS: refused too",c3);
const c4=await j("POST","/v1/customers",{externalKey:"u1-"+run,name:"Buyer",email},A); ok(c4.s===200&&c4.d.existing&&c4.d.id===c1.d.id,"same user id again: returns that customer (safe retry)",c4);
const c5=await j("POST","/v1/customers",{externalKey:"b1-"+run,name:"Buyer",email},B); ok(c5.s===201,"another app may have its own customer with that email",c5);
const [d1,d2]=await Promise.all([j("POST","/v1/customers",{externalKey:"x1-"+run,name:"Dbl",email:"dbl-"+email},A),j("POST","/v1/customers",{externalKey:"x2-"+run,name:"Dbl",email:"dbl-"+email},A)]);
ok([d1.s,d2.s].sort().join()==="201,409","a double click (two at once) makes only one customer",[d1,d2]);
console.log(failed?failed+" FAILED":"ALL PASSED"); process.exit(failed?1:0);

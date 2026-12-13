// VazhikavalAI frontend. Set API_BASE to match your Spring Boot server.
const API_BASE = "http://localhost:8080";
const ROUTE_API = `${API_BASE}/api/route`;

const mapStyle = {color:"#5795ff",weight:5,opacity:.9};
const heroMap = L.map("heroMap",{zoomControl:false,scrollWheelZoom:false}).setView([13.0827,80.2707],12);
const routeMap = L.map("routeMap").setView([13.0827,80.2707],12);
const tileLayer = "https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png";
const attribution = '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>';
L.tileLayer(tileLayer,{attribution,maxZoom:19}).addTo(heroMap);
L.tileLayer(tileLayer,{attribution,maxZoom:19}).addTo(routeMap);
L.polyline([[13.0645,80.2500],[13.075,80.262],[13.0827,80.2707],[13.095,80.286]],{color:"#5898ff",weight:4,dashArray:"8 7"}).addTo(heroMap);
L.circleMarker([13.0645,80.2500],{radius:7,color:"#fff",fillColor:"#4bd99c",fillOpacity:1}).addTo(heroMap);
L.circleMarker([13.095,80.286],{radius:7,color:"#fff",fillColor:"#8c78ff",fillOpacity:1}).addTo(heroMap);
let routeLayers=[];

const form=document.getElementById("routeForm");
const sourceInput=document.getElementById("source");
const destinationInput=document.getElementById("destination");
const results=document.getElementById("results");
const routeBtn=document.getElementById("routeBtn");

document.getElementById("menuBtn").addEventListener("click",()=>document.querySelector(".nav-links").classList.toggle("open"));
document.querySelectorAll(".nav-links a").forEach(a=>a.addEventListener("click",()=>document.querySelector(".nav-links").classList.remove("open")));
document.getElementById("swapBtn").addEventListener("click",()=>{const v=sourceInput.value;sourceInput.value=destinationInput.value;destinationInput.value=v;});
document.getElementById("resetMap").addEventListener("click",()=>routeMap.setView([13.0827,80.2707],12));

document.getElementById("locationBtn").addEventListener("click",()=>{
  if(!navigator.geolocation){alert("Location is not supported by this browser.");return;}
  navigator.geolocation.getCurrentPosition(async pos=>{
    const {latitude,longitude}=pos.coords;
    try{
      const response=await fetch(`https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${latitude}&lon=${longitude}`);
      const data=await response.json(); sourceInput.value=data.display_name||`${latitude}, ${longitude}`;
    }catch{sourceInput.value=`${latitude.toFixed(5)}, ${longitude.toFixed(5)}`;}
  },()=>alert("Location permission was denied or unavailable."));
});

form.addEventListener("submit",async event=>{
  event.preventDefault();
  const source=sourceInput.value.trim(), destination=destinationInput.value.trim();
  if(!source||!destination){return;}
  routeBtn.disabled=true;routeBtn.innerHTML="Analyzing route…";
  try{
    // Try the existing Spring Boot API first. Adjust request keys if your controller expects different names.
    const response=await fetch(ROUTE_API,{
      method:"POST",headers:{"Content-Type":"application/json"},
      body:JSON.stringify({source,destination,travelMode:document.getElementById("travelMode").value})
    });
    if(!response.ok)throw new Error(`Backend returned ${response.status}`);
    const data=await response.json();
    renderBackendResult(data,source,destination);
  }catch(error){
    console.warn("Backend API unavailable; showing map route fallback:",error);
    // Fallback uses public geocoding and OSRM route data. No safety score is fabricated.
    try{await showOSRMRoute(source,destination);}
    catch(e){alert("Unable to find this route. Check the locations and make sure your backend is running.\n"+e.message);}
  }finally{routeBtn.disabled=false;routeBtn.innerHTML='Analyze Route <span>→</span>';}
});

async function geocode(query){
  const url=`https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&q=${encodeURIComponent(query)}`;
  const r=await fetch(url);if(!r.ok)throw new Error("Location search failed");
  const arr=await r.json();if(!arr.length)throw new Error(`Location not found: ${query}`);
  return {lat:Number(arr[0].lat),lon:Number(arr[0].lon),label:arr[0].display_name};
}
async function showOSRMRoute(source,destination){
  const a=await geocode(source),b=await geocode(destination);
  const mode=document.getElementById("travelMode").value;
  // OSRM demo routing server supports driving. For walking/cycling, use a suitable routing service.
  const url=`https://router.project-osrm.org/route/v1/driving/${a.lon},${a.lat};${b.lon},${b.lat}?overview=full&geometries=geojson`;
  const r=await fetch(url);if(!r.ok)throw new Error("Routing service unavailable");
  const data=await r.json();if(!data.routes?.length)throw new Error("No route returned");
  const route=data.routes[0];clearRoutes();
  const coords=route.geometry.coordinates.map(c=>[c[1],c[0]]);
  const line=L.polyline(coords,{...mapStyle}).addTo(routeMap);routeLayers.push(line);
  const start=L.marker([a.lat,a.lon]).addTo(routeMap).bindPopup("Starting point");
  const end=L.marker([b.lat,b.lon]).addTo(routeMap).bindPopup("Destination");routeLayers.push(start,end);
  routeMap.fitBounds(line.getBounds(),{padding:[40,40]});
  displayResult({distance:route.distance/1000,duration:route.duration/60,safetyScore:null,safetyLevel:"Unavailable",factors:null},false);
}
function renderBackendResult(data,source,destination){
  // Support common response shapes. Review this mapping against your controller's JSON.
  const route=data.route||data;
  const distance=route.distance??route.distanceKm??route.totalDistance;
  const duration=route.duration??route.durationMinutes??route.estimatedTime;
  const score=route.safetyScore??route.score;
  const level=route.safetyLevel??route.level??route.classification;
  const factors=route.factors??route.safetyFactors??null;
  displayResult({distance,duration,safetyScore:score,safetyLevel:level,factors},true);
  // If backend returns geometry as [lat,lon] coordinates, draw it.
  if(Array.isArray(route.coordinates)&&route.coordinates.length){
    clearRoutes();const line=L.polyline(route.coordinates,{...mapStyle}).addTo(routeMap);routeLayers.push(line);routeMap.fitBounds(line.getBounds(),{padding:[40,40]});
  }else{
    // Backend result may not include map geometry. Show OSM route as a visual route if available.
    showOSRMRoute(source,destination).catch(console.warn);
  }
}
function displayResult(result,fromBackend){
  results.hidden=false;results.scrollIntoView({behavior:"smooth",block:"start"});
  document.getElementById("distance").textContent=result.distance==null?"—":`${Number(result.distance).toFixed(1)} km`;
  document.getElementById("duration").textContent=result.duration==null?"—":formatDuration(Number(result.duration));
  const score=document.getElementById("safetyScore"),level=document.getElementById("safetyLevel");
  if(result.safetyScore==null){score.textContent="N/A";level.textContent="Safety data unavailable";}
  else{score.textContent=`${result.safetyScore}/100`;level.textContent=result.safetyLevel||classify(result.safetyScore);}
  document.getElementById("dataBadge").textContent=fromBackend?"Backend response":"Route data · safety unavailable";
  renderFactors(result.factors);
}
function renderFactors(factors){
  const labels=["Road quality","Traffic","Lighting","Weather"];
  const container=document.getElementById("factors");
  if(!factors){container.innerHTML=labels.map(label=>`<div class="factor"><span>${label}</span><div class="bar"><i style="width:0%"></i></div><b>N/A</b></div>`).join("");return;}
  container.innerHTML=labels.map(label=>{
    const value=factors[label]??factors[label.toLowerCase().replace(" ","")]??factors[label.toLowerCase().replace(" ","_")];
    const numeric=typeof value==="number"?value:null;
    return `<div class="factor"><span>${label}</span><div class="bar"><i style="width:${numeric==null?0:Math.max(0,Math.min(100,numeric))}%"></i></div><b>${numeric==null?(value??"N/A"):numeric}</b></div>`;
  }).join("");
}
function classify(score){return score>=75?"Safe":score>=40?"Moderate":"Risky";}
function formatDuration(minutes){minutes=Math.round(minutes);const h=Math.floor(minutes/60),m=minutes%60;return h?`${h} hr ${m} min`:`${m} min`;}
function clearRoutes(){routeLayers.forEach(layer=>routeMap.removeLayer(layer));routeLayers=[];}

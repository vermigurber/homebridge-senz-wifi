'use strict';
const BASE = 'https://www.pentairthermalwifi.com';
// Error messages are deliberately sanitized: no URLs, sessions or response bodies.
class SenzApiError extends Error {
  constructor(kind, detail = {}) {
    const label = kind === 'http' ? `HTTP ${detail.status}`
      : kind === 'api' ? 'API error'
      : kind === 'timeout' ? 'request timeout'
      : kind === 'network' ? 'network error'
      : kind === 'auth' ? 'authentication error'
      : kind === 'json' ? 'invalid JSON response'
      : kind === 'response' ? 'invalid API response'
      : kind === 'update' ? 'update not confirmed'
      : 'unexpected error';
    super(`SENZ ${label}`);
    this.name = 'SenzApiError';
    this.kind = kind;
    this.httpStatus = detail.status ?? null;
  }
}

function errorLabel(error) {
  return error instanceof SenzApiError ? error.message : 'SENZ unexpected internal error';
}

class PentairClient {
  constructor(email, password, onRenewed) {
    this.email = email;
    this.password = password;
    this.session = null;
    this.loginPromise = null;
    this.loginCount = 0;
    this.onRenewed = onRenewed;
  }

  async request(path, {method = 'GET', body, retryAuth = true} = {}) {
    let response;
    try {
      response = await fetch(BASE + path, {
        method,
        redirect: 'error',
        credentials: 'omit',
        cache: 'no-store',
        referrerPolicy: 'no-referrer',
        headers: body ? {'Content-Type': 'application/json'} : {},
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(15000)
      });
    } catch (error) {
      const kind = error?.name === 'TimeoutError' || error?.name === 'AbortError'
        ? 'timeout' : 'network';
      throw new SenzApiError(kind);
    }

    if (response.status === 401 || response.status === 403) {
      // Treat authorization failures as potentially invalid sessions.
      this.session = null;
      if (method === 'GET' && retryAuth && /[?&]sessionId=/.test(path)) {
        await this.login();
        const newPath = path.replace(/([?&]sessionId=)[^&]*/,
          (_, prefix) => prefix + encodeURIComponent(this.session));
        return this.request(newPath, {method, retryAuth: false});
      }
      // Never replay writes automatically; their outcome might be uncertain.
      throw new SenzApiError('http', {status: response.status});
    }
    if (!response.ok) throw new SenzApiError('http', {status: response.status});

    let result;
    try {
      result = await response.json();
    } catch (_) {
      throw new SenzApiError('json');
    }
    if (result && typeof result === 'object' && !Array.isArray(result) &&
        result.ErrorCode !== undefined && result.ErrorCode !== null &&
        String(result.ErrorCode) !== '0') {
      throw new SenzApiError('api');
    }
    return result;
  }

  async login() {
    // Avoid parallel logins that might invalidate each other's sessions.
    if (this.loginPromise) return this.loginPromise;
    this.loginPromise = (async () => {
      const response = await this.request('/api/authenticate/user', {
        method: 'POST',
        body: {email: this.email, password: this.password, application: '1', confirm: ''},
        retryAuth: false
      });
      if (typeof response?.SessionId !== 'string' || !response.SessionId) {
        throw new SenzApiError('auth');
      }
      this.session = response.SessionId;
      if (this.loginCount > 0 && typeof this.onRenewed === 'function') this.onRenewed();
      this.loginCount++;
    })();
    try { await this.loginPromise; }
    finally { this.loginPromise = null; }
  }

  async reauthenticate() {
    this.session = null;
    await this.login();
  }

  async list() {
    if (!this.session) await this.login();
    const result = await this.request('/api/thermostats?sessionId=' + encodeURIComponent(this.session));
    if (Array.isArray(result)) return result;
    if (!result || typeof result !== 'object') throw new SenzApiError('response');
    if (Array.isArray(result.Groups)) {
      return result.Groups.flatMap(group => Array.isArray(group.Thermostats) ? group.Thermostats : []);
    }
    if (Array.isArray(result.Thermostats)) return result.Thermostats;
    if (Array.isArray(result.thermostats)) return result.thermostats;
    throw new SenzApiError('response');
  }

  async update(serial, original, changes) {
    if (!this.session) await this.login();
    // Preserve all schedule and configuration fields supplied by the API.
    const payload = {...original, ...changes};
    for (const key of ['SerialNumber','Serialnumber','serialnumber','Temperature',
      'Heating','Online','ErrorCode','Group','GroupName','Name','Id','ID',
      'LastPrimaryModeIsAuto']) delete payload[key];
    const path = '/api/thermostat?sessionId=' + encodeURIComponent(this.session) +
      '&serialnumber=' + encodeURIComponent(serial);
    // POST is performed at most once, even after a timeout or 401/403.
    const result = await this.request(path, {method: 'POST', body: payload, retryAuth: false});
    if (result?.Success !== true) throw new SenzApiError('update');
  }
}

class SenzPlatform {
 constructor(log,config,api) {
  this.log=log;this.config=config;this.api=api;this.cached=[];this.timer=null;this.busy=false;this.state=null;
  this.pollInProgress = false;
  this.pollFailures = 0;
  this.lastRecoveryAttempt = 0;
  this.lastLoggedMode = null;
  this.writeGeneration = 0;
  this.client=new PentairClient(config.email,config.password,
    () => this.log.info('SENZ API session renewed'));
  api.on('didFinishLaunching',()=>{this.start().catch(()=>log.error('SENZ startup failed. Check credentials, API connectivity and configuration.'));});
  api.on('shutdown',()=>{if(this.timer) clearInterval(this.timer);});
 }
 configureAccessory(a){this.cached.push(a);}
 async fetchState(){
  const all=await this.client.list();
  const serial=this.config.serialNumber?String(this.config.serialNumber):null;
  const match=serial?all.find(x=>String(x.SerialNumber??x.Serialnumber??x.serialnumber)===serial):(all.length===1?all[0]:null);
  if(!match) throw new Error(`Cannot select thermostat (${all.length} returned); configure serialNumber`);
  const sn=String(match.SerialNumber??match.Serialnumber??match.serialnumber??serial);
  if(!sn||sn==='undefined') throw new Error('Thermostat serial number missing in API response');
  return {raw:match,serial:sn};
 }
 async start(){
  if(!this.config.email||!this.config.password) {this.log.error('Configure SENZ email and password');return;}
  this.state=await this.fetchState();
  const hap=this.api.hap;this.C=hap.Characteristic;this.S=hap.Service;
  const uuid=hap.uuid.generate('senz-wifi-'+this.state.serial);
  const thermostatName=String(
    this.config.name || this.state.raw.Room || 'SENZ WiFi'
  );
  let a=this.cached.find(x=>x.UUID===uuid);
  if(!a){a=new this.api.platformAccessory(thermostatName,uuid);this.api.registerPlatformAccessories('homebridge-senz-wifi','SenzWifi',[a]);}
  this.accessory=a;
  a.displayName=thermostatName;

  const info=a.getService(this.S.AccessoryInformation);
  info.setCharacteristic(this.C.Name,thermostatName);
  info.setCharacteristic(this.C.Manufacturer,'Raychem');
  info.setCharacteristic(this.C.Model,'SENZ WiFi');
  info.setCharacteristic(this.C.SerialNumber,String(this.state.serial));
  for(const old of this.cached) if(old.UUID!==uuid) this.api.unregisterPlatformAccessories('homebridge-senz-wifi','SenzWifi',[old]);
  const t=a.getService(this.S.Thermostat)||a.addService(this.S.Thermostat);this.thermostat=t;
  t.setCharacteristic(this.C.Name,thermostatName);
  t.setCharacteristic(this.C.TemperatureDisplayUnits,this.C.TemperatureDisplayUnits.CELSIUS);
  t.getCharacteristic(this.C.CurrentTemperature).onGet(()=>this.current());
  t.getCharacteristic(this.C.TargetTemperature).setProps({minValue:5,maxValue:35,minStep:0.5}).onGet(()=>this.target()).onSet(async v=>{await this.write({RegulationMode:3,ManualTemperature:Math.round(Number(v)*100)});});
  t.getCharacteristic(this.C.CurrentHeatingCoolingState).onGet(()=>this.state.raw.Heating?this.C.CurrentHeatingCoolingState.HEAT:this.C.CurrentHeatingCoolingState.OFF);
  t.getCharacteristic(this.C.TargetHeatingCoolingState).setProps({validValues:[1,3]}).onGet(()=>Number(this.state.raw.RegulationMode)===1?3:1).onSet(async v=>{
   if(Number(v)===3) await this.write({RegulationMode:1,VacationEnabled:0});
   else if(Number(v)===1) await this.write({RegulationMode:3,ManualTemperature:Number(this.state.raw.ManualTemperature)||1100,VacationEnabled:0});
   else throw new Error('Unsupported mode');
  });
  const away=a.getService('Away')||a.addService(this.S.Switch,'Away','away');this.away=away;
  away.getCharacteristic(this.C.On).onGet(()=>this.isAway()).onSet(async on=>{
   if(on) await this.write({RegulationMode:3,ManualTemperature:Math.round(Number(this.config.awayTemperature??11)*100),VacationEnabled:0});
   else await this.write({RegulationMode:1,VacationEnabled:0});
  });
  const auto=a.getService('Auto')||a.addService(this.S.Switch,'Auto','auto');
  this.auto=auto;
  auto.getCharacteristic(this.C.On)
    .onGet(()=>Number(this.state.raw.RegulationMode)===1)
    .onSet(async on=>{
      if(on){
        this.log.info('SENZ Auto requested');
        await this.write({RegulationMode:1,VacationEnabled:0});
      } else {
        throw new Error('Use the thermostat, Away or Boost to leave Auto mode');
      }
    });
  const boost=a.getService('Boost')||a.addService(this.S.Switch,'Boost','boost');
  this.boost=boost;
  boost.getCharacteristic(this.C.On)
    .onGet(()=>Number(this.state.raw.RegulationMode)===2)
    .onSet(async on=>{
      if(!on){
        await this.write({RegulationMode:1,ComfortOverride:0,VacationEnabled:0});
        return;
      }

      // SENZ uses local wall-clock time with a +0000 suffix.
      const parts=new Intl.DateTimeFormat('en-GB',{
        timeZone:(this.config.timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone || 'Europe/Stockholm'),
        year:'numeric',month:'2-digit',day:'2-digit',
        hour:'2-digit',minute:'2-digit',second:'2-digit',
        hourCycle:'h23'
      }).formatToParts(new Date(Date.now()+7200000));

      const get=k=>parts.find(p=>p.type===k).value;
      const endTime=`${get('day')}-${get('month')}-${get('year')} ${get('hour')}:${get('minute')}:${get('second')}+0000`;

      await this.write({
        RegulationMode:2,
        ComfortOverride:1,
        ComfortTemperature:2400,
        ComfortEndTime:endTime,
        BoostDuration:7200,
        BoostFloorTemp:2400,
        BoostRoomTemp:2600,
        VacationEnabled:0
      });
    });
  this.refresh();
  this.timer=setInterval(()=>{this.poll().catch(()=>this.log.warn('SENZ polling encountered an unexpected error'));},Math.max(30,Number(this.config.pollSeconds)||60)*1000);
  this.log.info('SENZ live thermostat connected');
 }
 current(){return Number(this.state.raw.Temperature)/100;}

 target(){
  const r=this.state.raw;
  const mode=Number(r.RegulationMode);

  // Constant/manual mode
  if(mode===3) return Number(r.ManualTemperature)/100;

  // Temporary override / Boost
  if(mode===2) return Number(r.ComfortTemperature)/100;

  // Automatic schedule
  if(mode===1){
   const schedules=r.Schedules;
   const selected=Number(r.SelectedSchedule);

   if(!Array.isArray(schedules) || !schedules[selected]){
    return Number(r.ComfortTemperature)/100;
   }

   const schedule=schedules[selected];

   // Use thermostat's local timezone (Sweden)
   const parts=new Intl.DateTimeFormat('en-GB',{
    timeZone:(this.config.timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone || 'Europe/Stockholm'),
    weekday:'short',
    hour:'2-digit',
    minute:'2-digit',
    second:'2-digit',
    hourCycle:'h23'
   }).formatToParts(new Date());

   const get=type=>parts.find(p=>p.type===type)?.value;

   const weekdays={
    Mon:1,Tue:2,Wed:3,Thu:4,
    Fri:5,Sat:6,Sun:7
   };

   const day=weekdays[get('weekday')];
   const nowSeconds=
    Number(get('hour'))*3600+
    Number(get('minute'))*60+
    Number(get('second'));

   const days=Array.isArray(schedule.Days)?schedule.Days:[];

   // Search backwards through the week to support
   // schedules without an event at midnight.
   for(let offset=0;offset<7;offset++){
    const searchDay=((day-1-offset+7)%7)+1;

    const entry=days.find(d=>
     Number(d.WeekDayGrpNo)===searchDay &&
     d.IsDefined!==false
    );

    if(!entry || !Array.isArray(entry.Events)) continue;

    const events=entry.Events
     .filter(e=>e.Active===true)
     .map(e=>{
      const match=/^(\d{2}):(\d{2}):(\d{2})$/.exec(e.Clock);
      if(!match) return null;

      return {
       seconds:Number(match[1])*3600+
               Number(match[2])*60+
               Number(match[3]),
       temperature:Number(e.TempFloor)/100
      };
     })
     .filter(e=>e &&
       Number.isFinite(e.temperature) &&
       e.temperature>=5 &&
       e.temperature<=35 &&
       e.seconds>=0 &&
       e.seconds<86400
     )
     .filter(e=>offset>0 || e.seconds<=nowSeconds)
     .sort((a,b)=>b.seconds-a.seconds);

    if(events.length) return events[0].temperature;
   }
  }

  // Fallback if the schedule cannot be evaluated
  return Number(r.ComfortTemperature)/100;
 }
 isAway(){return Number(this.state.raw.RegulationMode)===3&&Math.abs(Number(this.state.raw.ManualTemperature)/100-Number(this.config.awayTemperature??11))<0.01;}
 logModeChange() {
  const raw = this.state.raw;
  const mode = Number(raw.RegulationMode);
  const manual = Number(raw.ManualTemperature);
  const vacation = Number(raw.VacationEnabled);
  const signature = `${mode}|${manual}|${vacation}`;
  if (signature === this.lastLoggedMode) return;
  this.lastLoggedMode = signature;
  this.log.info('SENZ state: RegulationMode=%s, ManualTemperature=%s, VacationEnabled=%s',
    Number.isFinite(mode) ? mode : 'n/a',
    Number.isFinite(manual) ? manual : 'n/a',
    Number.isFinite(vacation) ? vacation : 'n/a');
 }
 refresh(){if(!this.thermostat)return;const C=this.C,t=this.thermostat;
  this.logModeChange();
  const current=this.current(),target=this.target();
  if(Number.isFinite(current)) t.updateCharacteristic(C.CurrentTemperature,current);
  if(Number.isFinite(target)) t.updateCharacteristic(C.TargetTemperature,target);
  t.updateCharacteristic(C.CurrentHeatingCoolingState,this.state.raw.Heating?C.CurrentHeatingCoolingState.HEAT:C.CurrentHeatingCoolingState.OFF);
  t.updateCharacteristic(C.TargetHeatingCoolingState,Number(this.state.raw.RegulationMode)===1?3:1);
  this.away.updateCharacteristic(C.On,this.isAway());
  if(this.boost) {
    this.boost.updateCharacteristic(
      C.On,
      Number(this.state.raw.RegulationMode)===2
    );
  }
  if(this.auto) {
    this.auto.updateCharacteristic(
      C.On,
      Number(this.state.raw.RegulationMode) === 1
    );
  }
 }
 // Reauthenticate after persistent failures, but never in a tight loop.
 isRecoverablePollingError(error) {
  if (!(error instanceof SenzApiError)) return false;
  return ['api', 'auth', 'network', 'timeout', 'json'].includes(error.kind) ||
    (error.kind === 'http' && (error.httpStatus === 401 || error.httpStatus === 403 || error.httpStatus >= 500));
 }

 async poll(){
  if(this.busy || this.pollInProgress) return;
  this.pollInProgress = true;
  const generation = this.writeGeneration;
  try {
    const state = await this.fetchState();
    if (generation !== this.writeGeneration || this.busy) return;
    this.state = state;
    this.refresh();
    if (this.pollFailures) this.log.info('SENZ polling recovered after %s failed attempts', this.pollFailures);
    this.pollFailures = 0;
  } catch (error) {
    this.pollFailures++;
    if (this.pollFailures === 1 || this.pollFailures === 3 || this.pollFailures % 10 === 0) {
      this.log.warn('SENZ polling failed (%s, consecutive failures: %s)',
        errorLabel(error), this.pollFailures);
    }

    const now = Date.now();
    if (this.pollFailures >= 3 && this.isRecoverablePollingError(error) &&
        now - this.lastRecoveryAttempt >= 5 * 60 * 1000 &&
        generation === this.writeGeneration && !this.busy) {
      this.lastRecoveryAttempt = now;
      this.log.warn('SENZ attempting controlled session recovery');
      try {
        await this.client.reauthenticate();
        const state = await this.fetchState();
        if (generation === this.writeGeneration && !this.busy) {
          this.state = state;
          this.refresh();
          this.log.info('SENZ polling recovered after session renewal');
          this.pollFailures = 0;
        }
      } catch (recoveryError) {
        this.log.warn('SENZ session recovery unsuccessful (%s)', errorLabel(recoveryError));
      }
    }
  } finally {
    this.pollInProgress = false;
  }
 }

 async write(changes){
  if (this.busy) throw new Error('SENZ request already in progress');
  this.busy = true;
  this.writeGeneration++;
  try {
    await this.client.update(this.state.serial, this.state.raw, changes);
    this.state = await this.fetchState();
    this.refresh();
  } catch (error) {
    this.log.warn('SENZ update not confirmed (%s); command not retried', errorLabel(error));
    // The remote server may still have applied a timed-out write.
    // Read actual state instead of replaying the command.
    try {
      this.state = await this.fetchState();
      this.refresh();
    } catch (refreshError) {
      this.log.warn('SENZ state refresh after update error failed (%s)', errorLabel(refreshError));
    }
    throw error;
  } finally {
    this.busy = false;
  }
 }

}
export default function initialize(api) {
  api.registerPlatform('SenzWifi', SenzPlatform);
}

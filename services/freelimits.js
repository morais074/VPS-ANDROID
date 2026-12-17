// Limites do plano Free (ordem 2026-12-17): 90% das funções bloqueadas,
// VPS básica: no máximo 2 projetos, VPS ligada por 3 horas por sessão.
'use strict';
const FREE = { maxProjects: 2, sessionHours: 3, lockedPercent: 90 };
const PRO_FEATURES = ['Projetos ilimitados','VPS ligada 24h','Link fixo','Terminal completo','SSH','Backups automáticos','Banco de dados','IA no painel','Agendamentos','Cluster de aparelhos'];
function isFree(tier){ return !tier || tier==='free'; }
function checkCreateProject(tier, currentCount, isAdmin){
  if (isAdmin || !isFree(tier)) return { ok:true };
  if (currentCount >= FREE.maxProjects) return { ok:false, code:'FREE_LIMITE_PROJETOS',
    error:'Plano Free: no máximo '+FREE.maxProjects+' projetos. Para desbloquear, adquira uma assinatura Pro.' };
  return { ok:true };
}
function sessionLimitMs(tier, isAdmin){ return (isAdmin||!isFree(tier)) ? null : FREE.sessionHours*3600*1000; }
function limitsPayload(tier, isAdmin){
  const free = isFree(tier) && !isAdmin;
  return { tier: tier||'free', free, maxProjects: free?FREE.maxProjects:null,
    sessionHours: free?FREE.sessionHours:null, lockedPercent: free?FREE.lockedPercent:0,
    proFeatures: PRO_FEATURES,
    message: free ? 'Você está no Free: básico liberado, o resto é Pro.' : 'Plano ativo: tudo liberado.' };
}
module.exports = { FREE, PRO_FEATURES, isFree, checkCreateProject, sessionLimitMs, limitsPayload };

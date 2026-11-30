function buildInterventionAccessClauses(user, techId) {
  if (user.role === 'TECH') {
    if (techId && techId !== user.id) {
      return [{ kind: 'CHECKUP' }, { techId: user.id }];
    }
    return [{ OR: [{ techId: user.id }, { kind: 'CHECKUP' }] }];
  }

  return techId ? [{ techId }] : [];
}

module.exports = { buildInterventionAccessClauses };

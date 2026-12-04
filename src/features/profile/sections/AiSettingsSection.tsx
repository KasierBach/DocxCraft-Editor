import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';

import { useTranslation } from '../../../i18n';
import { getAiSettings, updateAiSettings } from '../../../lib/workspaceApi';

export function AiSettingsSection() {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const [providerChoice, setProviderChoice] = useState<string | null>(null);
  const settingsQuery = useQuery({ queryKey: ['ai-settings'], queryFn: getAiSettings });
  const saveMutation = useMutation({
    mutationFn: updateAiSettings,
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['ai-settings'] }),
  });

  if (settingsQuery.isLoading) return <p className="panel-copy">{t('profile.loading')}</p>;
  if (settingsQuery.isError || !settingsQuery.data) {
    return <p className="panel-copy">{t('profile.aiUnavailable')}</p>;
  }

  const settings = settingsQuery.data;
  const providers = settings.providers ?? [];
  const providerId = providerChoice ?? settings.provider;
  const provider = providers.find(({ id }) => id === providerId);
  const defaultModel = provider?.models.includes(settings.model) ? settings.model : provider?.models[0];
  return (
    <div className="profile-section-stack">
      <section className="profile-section">
        <h2>{t('profile.aiTitle')}</h2>
        <p className="panel-copy">{t('profile.aiCopy')}</p>
        <form
          className="profile-form"
          onSubmit={(event) => {
            event.preventDefault();
            if (!provider) return;
            const form = new FormData(event.currentTarget);
            saveMutation.mutate({
              provider: provider.id,
              model: String(form.get('model') ?? defaultModel ?? ''),
              enabled: form.get('enabled') === 'on',
            });
          }}
        >
          <label className="profile-form__field">
            <span>{t('profile.aiProvider')}</span>
            <select name="provider" value={provider?.id ?? ''} onChange={(event) => setProviderChoice(event.target.value)} disabled={providers.length === 0}>
              <option value="" disabled>{t('profile.aiProvider')}</option>
              {providers.map((provider) => (
                <option key={provider.id} value={provider.id}>
                  {provider.label}
                </option>
              ))}
            </select>
          </label>
          <label className="profile-form__field">
            <span>{t('profile.aiModel')}</span>
            <select key={providerId} name="model" defaultValue={defaultModel} disabled={!provider} required>
              {provider?.models.map((model) => (
                <option key={model} value={model}>{model}</option>
              ))}
            </select>
          </label>
          <label className="profile-form__field">
            <span>{t('profile.aiBaseUrl')}</span>
            <input name="baseUrl" type="url" value={provider?.defaultBaseUrl ?? ''} readOnly />
          </label>
          <label className="profile-form__checkbox">
            <input name="enabled" type="checkbox" defaultChecked={settings.enabled} disabled={!provider} />
            <span>{t('profile.aiEnabled')}</span>
          </label>
          <p className="profile-section__note">
            {t('profile.aiKeySource', { source: settings.keySource, configured: settings.apiKeyConfigured ? t('profile.yes') : t('profile.no') })}
          </p>
          {providers.length === 0 && <p className="panel-copy" role="status">{t('profile.aiUnavailable')}</p>}
          {saveMutation.isError && <p className="panel-copy" role="alert">{t('app.saveFailed')}</p>}
          <button type="submit" className="action-button action-button--primary" disabled={!provider || saveMutation.isPending}>
            {saveMutation.isPending ? t('profile.saving') : t('profile.save')}
          </button>
        </form>
      </section>
      <section className="profile-section">
        <h2>{t('profile.aiProviders')}</h2>
        <div className="profile-ai-grid">
          {providers.map((provider) => (
            <article className="profile-ai-provider" key={provider.id}>
              <strong>{provider.label}</strong>
              <span>{provider.protocol}</span>
              <small>{provider.capabilities.join(' · ')}</small>
            </article>
          ))}
        </div>
      </section>
      <section className="profile-section">
        <h2>{t('profile.aiUsage')}</h2>
        <p className="panel-copy">{t('profile.aiUsageCopy', { used: settings.usage.requests, max: settings.maxRequestsPerHour })}</p>
      </section>
    </div>
  );
}

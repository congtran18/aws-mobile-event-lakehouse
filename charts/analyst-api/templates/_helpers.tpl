{{/*
Chart helpers. Names follow the Helm and Kubernetes recommended labels so
kubectl, Argo CD, and dashboards all group resources the same way.
*/}}

{{- define "analyst-api.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "analyst-api.fullname" -}}
{{- if .Values.fullnameOverride -}}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- $name := default .Chart.Name .Values.nameOverride -}}
{{- if contains $name .Release.Name -}}
{{- .Release.Name | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-%s" .Release.Name $name | trunc 63 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}
{{- end -}}

{{- define "analyst-api.chartLabel" -}}
{{- printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{/* Selector labels must stay stable across upgrades. Never add version or chart labels here. */}}
{{- define "analyst-api.selectorLabels" -}}
app.kubernetes.io/name: {{ include "analyst-api.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}

{{- define "analyst-api.labels" -}}
helm.sh/chart: {{ include "analyst-api.chartLabel" . }}
{{ include "analyst-api.selectorLabels" . }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
app.kubernetes.io/part-of: aws-mobile-event-lakehouse
{{- end -}}

{{- define "analyst-api.serviceAccountName" -}}
{{- if .Values.serviceAccount.create -}}
{{- default (include "analyst-api.fullname" .) .Values.serviceAccount.name -}}
{{- else -}}
{{- default "default" .Values.serviceAccount.name -}}
{{- end -}}
{{- end -}}

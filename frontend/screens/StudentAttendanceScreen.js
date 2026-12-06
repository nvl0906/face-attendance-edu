import {
  View, Text, StyleSheet, TouchableOpacity, Image,
  ActivityIndicator, SafeAreaView, StatusBar, ScrollView, useWindowDimensions,
} from 'react-native';
import { useState, useEffect, useCallback, useMemo } from 'react';
import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import { BarChart } from 'react-native-gifted-charts';
import Toast from 'react-native-toast-message';
import api from '../utils/api';

/* ── constants ── */
const MORNING   = '#5b4fcf';
const AFTERNOON = '#f2a33a';
const EXPECTED  = '#e74c3c';

const RANGES = [
  { label: '7 j',  days: 7 },
  { label: '30 j', days: 30 },
  { label: '90 j', days: 90 },
  { label: '1 an', days: 365 },
];

/* ── helpers ── */
const getInitials = (name = '') =>
  name.split(' ').map(n => n[0]).join('').slice(0, 2).toUpperCase();

const AVATAR_COLORS = ['#eeeaff', '#e1f5ee', '#faeeda', '#fbeaf0', '#e6f1fb'];
const avatarBg = (name = '') =>
  AVATAR_COLORS[name.charCodeAt(0) % AVATAR_COLORS.length];

const pad = (n) => String(n).padStart(2, '0');
// local date (avoids the UTC shift of toISOString)
const toISODate = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const shortDate = (iso) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}`; // DD/MM
const round2 = (n) => Math.round(n * 100) / 100;

const formatHours = (h) => {
  const totalMin = Math.round(h * 60);
  return `${Math.floor(totalMin / 60)}h${pad(totalMin % 60)}`;
};

const StudentAttendanceScreen = ({ route, navigation }) => {
  const { student, classroom } = route.params; // student: { id, fullname, username, profile }
  const { width } = useWindowDimensions();

  const [rangeDays, setRangeDays] = useState(30);
  const [points,    setPoints]    = useState([]);
  const [loading,   setLoading]   = useState(true);
  const [selected,  setSelected]  = useState(null);

  /* ── fetch chart data ── */
  const fetchChart = useCallback(async () => {
    setLoading(true);
    setSelected(null);
    try {
      const end   = new Date();
      const start = new Date();
      start.setDate(end.getDate() - rangeDays);

      const { data } = await api.get(`/student/${student.id}/attendance-chart`, {
        params: { start: toISODate(start), end: toISODate(end) },
      });
      setPoints(data.points ?? []);
    } catch (err) {
      setPoints([]);
      if (err.response?.status === 530 || err.response?.status === 502) {
        Toast.show({
          type: 'error',
          text1: '❌ SERVEUR INDISPONIBLE!',
          text2: '❌ Veuillez réessayer ultérieurement!',
          position: 'top',
        });
      } else {
        Toast.show({
          type: 'error',
          text1: '❌ ERREUR!',
          text2: 'Impossible de charger les données.',
          position: 'top',
        });
      }
    } finally {
      setLoading(false);
    }
  }, [student.id, rangeDays]);

  useEffect(() => { fetchChart(); }, [fetchChart]);

  /* ── chart data ── */
  const expected = points.length ? points[points.length - 1].expected_total_hours : 0;

  const stackData = useMemo(() => points.map(p => ({
    label: shortDate(p.date),
    labelTextStyle: { color: p.is_absent ? EXPECTED : '#999', fontSize: 10 },
    stacks: [
      { value: round2(p.morning_hours),   color: MORNING },
      { value: round2(p.afternoon_hours), color: AFTERNOON },
    ],
    onPress: () => setSelected(p),
  })), [points]);

  const maxValue = useMemo(() => {
    const maxTotal = Math.max(expected, ...points.map(p => p.total_hours), 1);
    return Math.ceil(maxTotal / 4) * 4 + 4; // multiple of 4 (4 sections) + headroom
  }, [points, expected]);

  /* ── summary ── */
  const summary = useMemo(() => {
    if (!points.length) return null;
    const rates = points.map(p => p.total_attendance_rate).filter(r => r != null);
    return {
      totalHours: points.reduce((a, p) => a + p.total_hours, 0),
      avgRate:    rates.length ? rates.reduce((a, r) => a + r, 0) / rates.length : 0,
      lateMin:    points.reduce((a, p) => a + p.late_minutes, 0),
      absences:   points.filter(p => p.is_absent).length,
    };
  }, [points]);

  const chartWidth = width - 32 - 60; // body padding + y-axis labels

  return (
    <SafeAreaView style={s.safe}>
      <StatusBar barStyle="light-content" backgroundColor="#5b4fcf" />

      {/* ── Header ── */}
      <View style={s.header}>
        <View style={s.headerTop}>
          <TouchableOpacity style={s.backBtn} onPress={() => navigation.navigate('Classroom', { classroom })}>
            <MaterialCommunityIcons name="arrow-left" size={20} color="#fff" />
          </TouchableOpacity>
          <View style={{ flex: 1, alignItems: 'center' }}>
            <Text style={s.headerTitle} numberOfLines={1}>{student.fullname}</Text>
            <Text style={s.headerSub}>@{student.username} · {classroom?.name}</Text>
          </View>
          {student.profile ? (
            <Image source={{ uri: student.profile }} style={s.headerAvatar} />
          ) : (
            <View style={[s.headerAvatar, s.headerAvatarFallback, { backgroundColor: avatarBg(student.fullname) }]}>
              <Text style={s.headerInitials}>{getInitials(student.fullname)}</Text>
            </View>
          )}
        </View>
      </View>

      {/* ── Body ── */}
      <View style={s.body}>
        <ScrollView showsVerticalScrollIndicator={false} contentContainerStyle={{ paddingBottom: 30 }}>

          {/* Range selector */}
          <View style={s.rangeRow}>
            {RANGES.map(r => (
              <TouchableOpacity
                key={r.days}
                style={[s.rangeChip, rangeDays === r.days && s.rangeChipActive]}
                onPress={() => setRangeDays(r.days)}
                activeOpacity={0.8}
              >
                <Text style={[s.rangeText, rangeDays === r.days && s.rangeTextActive]}>{r.label}</Text>
              </TouchableOpacity>
            ))}
          </View>

          {loading ? (
            <View style={s.centered}>
              <ActivityIndicator size="large" color="#5b4fcf" />
              <Text style={{ color: '#999', fontSize: 14, marginTop: 8 }}>Chargement en cours...</Text>
            </View>
          ) : points.length === 0 ? (
            <View style={s.emptyWrap}>
              <View style={s.emptyIcon}>
                <MaterialCommunityIcons name="chart-bar" size={36} color="#c8c2f5" />
              </View>
              <Text style={s.emptyTitle}>Aucune donnée de présence</Text>
              <Text style={s.emptySub}>Aucun enregistrement sur cette période.</Text>
            </View>
          ) : (
            <>
              {/* Summary cards */}
              <View style={s.statsRow}>
                <View style={s.statCard}>
                  <Text style={s.statValue}>{formatHours(summary.totalHours)}</Text>
                  <Text style={s.statLabel}>Total</Text>
                </View>
                <View style={s.statCard}>
                  <Text style={s.statValue}>{summary.avgRate.toFixed(0)}%</Text>
                  <Text style={s.statLabel}>Taux moyen</Text>
                </View>
                <View style={s.statCard}>
                  <Text style={s.statValue}>{summary.lateMin}</Text>
                  <Text style={s.statLabel}>Retard (min)</Text>
                </View>
                <View style={s.statCard}>
                  <Text style={[s.statValue, summary.absences > 0 && { color: EXPECTED }]}>{summary.absences}</Text>
                  <Text style={s.statLabel}>Absences</Text>
                </View>
              </View>

              {/* Chart */}
              <Text style={s.sectionLabel}>DURÉE DE PRÉSENCE PAR JOUR</Text>
              <View style={s.chartCard}>
                <BarChart
                  stackData={stackData}
                  width={chartWidth}
                  height={200}
                  barWidth={22}
                  spacing={16}
                  initialSpacing={10}
                  noOfSections={4}
                  maxValue={maxValue}
                  yAxisLabelSuffix="h"
                  yAxisTextStyle={{ color: '#999', fontSize: 10 }}
                  yAxisThickness={0}
                  xAxisColor="#ececec"
                  rulesColor="#f0f0f0"
                  showReferenceLine1
                  referenceLine1Position={expected}
                  referenceLine1Config={{
                    color: EXPECTED, dashWidth: 5, dashGap: 4, thickness: 1.5,
                  }}
                  scrollToEnd
                  showScrollIndicator
                  isAnimated={points.length <= 60}
                />

                {/* Legend */}
                <View style={s.legendRow}>
                  <View style={s.legendItem}><View style={[s.dot, { backgroundColor: MORNING }]} /><Text style={s.legendText}>Matin</Text></View>
                  <View style={s.legendItem}><View style={[s.dot, { backgroundColor: AFTERNOON }]} /><Text style={s.legendText}>Après-midi</Text></View>
                  <View style={s.legendItem}><View style={[s.dash, { backgroundColor: EXPECTED }]} /><Text style={s.legendText}>Attendu ({formatHours(expected)})</Text></View>
                </View>
              </View>

              {/* Selected day detail */}
              <View style={s.detailCard}>
                {selected ? (
                  <>
                    <View style={s.detailHeader}>
                      <Text style={s.detailDate}>{selected.date}</Text>
                      {selected.is_absent && (
                        <View style={s.absentBadge}><Text style={s.absentText}>Absent</Text></View>
                      )}
                    </View>
                    <View style={s.detailRow}><Text style={s.detailKey}>Matin</Text><Text style={s.detailVal}>{formatHours(selected.morning_hours)}</Text></View>
                    <View style={s.detailRow}><Text style={s.detailKey}>Après-midi</Text><Text style={s.detailVal}>{formatHours(selected.afternoon_hours)}</Text></View>
                    <View style={s.detailRow}><Text style={s.detailKey}>Total</Text><Text style={s.detailVal}>{formatHours(selected.total_hours)} / {formatHours(selected.expected_total_hours)}</Text></View>
                    <View style={s.detailRow}><Text style={s.detailKey}>Taux de présence</Text><Text style={s.detailVal}>{selected.total_attendance_rate ?? 0}%</Text></View>
                    <View style={s.detailRow}><Text style={s.detailKey}>Retard</Text><Text style={s.detailVal}>{selected.late_minutes} min</Text></View>
                  </>
                ) : (
                  <Text style={s.detailHint}>Touchez une barre pour voir le détail du jour.</Text>
                )}
              </View>
            </>
          )}
        </ScrollView>
      </View>
    </SafeAreaView>
  );
};

/* ── Styles (same palette as ClassroomScreen) ── */
const s = StyleSheet.create({
  safe: { flex: 1, backgroundColor: '#5b4fcf' },

  header: { backgroundColor: '#5b4fcf', paddingHorizontal: 18, paddingTop: 30, paddingBottom: 24 },
  headerTop: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  backBtn: {
    width: 34, height: 34, borderRadius: 10,
    backgroundColor: 'rgba(255,255,255,0.15)',
    justifyContent: 'center', alignItems: 'center',
  },
  headerTitle: { fontSize: 20, fontWeight: '700', color: '#fff' },
  headerSub:   { fontSize: 12, color: 'rgba(255,255,255,0.8)', marginTop: 2 },
  headerAvatar: { width: 36, height: 36, borderRadius: 18 },
  headerAvatarFallback: { justifyContent: 'center', alignItems: 'center' },
  headerInitials: { fontSize: 13, fontWeight: '700', color: '#5b4fcf' },

  body: {
    flex: 1, backgroundColor: '#f4f6fb',
    borderTopLeftRadius: 24, borderTopRightRadius: 24,
    paddingTop: 16, paddingHorizontal: 16,
  },

  /* Range chips */
  rangeRow: { flexDirection: 'row', gap: 8, marginBottom: 14 },
  rangeChip: {
    paddingVertical: 7, paddingHorizontal: 16, borderRadius: 20,
    backgroundColor: '#fff', borderWidth: 1, borderColor: '#ececec',
  },
  rangeChipActive: { backgroundColor: '#5b4fcf', borderColor: '#5b4fcf' },
  rangeText:       { fontSize: 13, fontWeight: '600', color: '#777' },
  rangeTextActive: { color: '#fff' },

  /* Stats */
  statsRow: { flexDirection: 'row', gap: 8, marginBottom: 16 },
  statCard: {
    flex: 1, backgroundColor: '#fff', borderRadius: 14,
    paddingVertical: 12, alignItems: 'center',
  },
  statValue: { fontSize: 16, fontWeight: '700', color: '#1a1a2e' },
  statLabel: { fontSize: 10, color: '#999', marginTop: 2 },

  sectionLabel: { fontSize: 11, fontWeight: '700', color: '#aaa', letterSpacing: 0.7, marginBottom: 10 },

  /* Chart */
  chartCard: { backgroundColor: '#fff', borderRadius: 14, padding: 12, marginBottom: 12 },
  legendRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 14, marginTop: 14 },
  legendItem: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  dot:  { width: 10, height: 10, borderRadius: 3 },
  dash: { width: 14, height: 2 },
  legendText: { fontSize: 11, color: '#666' },

  /* Detail */
  detailCard: { backgroundColor: '#fff', borderRadius: 14, padding: 14 },
  detailHeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 },
  detailDate: { fontSize: 14, fontWeight: '700', color: '#1a1a2e' },
  detailRow: {
    flexDirection: 'row', justifyContent: 'space-between',
    paddingVertical: 6, borderTopWidth: 1, borderTopColor: '#f5f5f5',
  },
  detailKey: { fontSize: 13, color: '#888' },
  detailVal: { fontSize: 13, fontWeight: '600', color: '#1a1a2e' },
  detailHint: { fontSize: 13, color: '#aaa', textAlign: 'center' },
  absentBadge: { backgroundColor: '#fdecea', borderRadius: 8, paddingVertical: 3, paddingHorizontal: 10 },
  absentText:  { fontSize: 11, fontWeight: '700', color: EXPECTED },

  /* Empty & loading */
  centered: { justifyContent: 'center', alignItems: 'center', marginTop: 50 },
  emptyWrap: { alignItems: 'center', marginTop: 60, gap: 8 },
  emptyIcon: {
    width: 72, height: 72, borderRadius: 24, backgroundColor: '#eeeaff',
    justifyContent: 'center', alignItems: 'center', marginBottom: 8,
  },
  emptyTitle: { fontSize: 15, fontWeight: '700', color: '#1a1a2e' },
  emptySub:   { fontSize: 13, color: '#aaa', textAlign: 'center' },
});

export default StudentAttendanceScreen;
